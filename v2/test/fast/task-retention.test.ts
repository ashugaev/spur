import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as artifactFiles from "../../src/session-artifacts.js";
import {
  ensureSessionArtifactsDir,
  setSessionArtifactOrigin,
  setSessionArtifactUserAdded,
} from "../../src/session-artifacts.js";
import { dueTaskDesks, TASK_RETENTION_DAY_MS } from "../../src/session-tasks.js";
import { TaskRetention } from "../../src/task-retention.js";
import { WORKTREE_KEY_PREFIX } from "../../src/task-store.js";
import { TaskService, transactTasks } from "../../src/tasks.js";
import { createTempDir } from "../helpers/common.js";

const NOW = Date.parse("2026-10-01T00:00:00Z");
const DAY = TASK_RETENTION_DAY_MS;
const history = "agent-history-session-2026-09-01T00-00-00-000Z-working-to-idle.jsonl";
const target = { project: "api", taskId: "1" };

async function fixture(retentionDays: number | null = null) {
  const dataDir = await createTempDir("spur-t11-");
  const tasks = new TaskService({ getDataDir: () => dataDir, hasProject: () => true });
  const tx = <T>(work: Parameters<typeof transactTasks<T>>[3]) =>
    transactTasks<T>(dataDir, true, undefined, work);
  await tasks.create({ project: "api", title: "Ship" });
  await tasks.changeStatus("api", "1", { expectedRevision: 1, status: "done" });
  const archive = (days: number | null, at: number) =>
    tx((store) => {
      const task = store.get("api", "1");
      if (!task) throw new Error("Missing fixture task");
      return store.update(
        "api",
        "1",
        task.revision,
        { archivedAtMs: at, retentionDays: days },
        new Date(at).toISOString(),
      );
    });
  await archive(retentionDays, NOW - DAY);
  const bind = (deskId: string, project = "api") =>
    tx((store) =>
      store.db
        .prepare(
          "INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(project, `desk:${deskId}`, "1", new Date(NOW).toISOString()),
    );
  const artifact = (deskId: string, id = history, modified = NOW - DAY) => {
    const path = join(ensureSessionArtifactsDir(dataDir, deskId), id);
    writeFileSync(path, "abc");
    utimesSync(path, modified / 1000, modified / 1000);
    setSessionArtifactOrigin(dataDir, deskId, id, "automatic");
    return path;
  };
  const startup = new Set<string>();
  const logSweep = vi.fn();
  const retention = new TaskRetention(dataDir, {
    inspectDesk: (_desk, inspect) => inspect(() => startup),
    logSweep,
    isActive: () => true,
  });
  const preview = async () => {
    const plan = await retention.cleanup(target);
    if (!("token" in plan)) throw new Error("Expected preview");
    return plan;
  };
  return { archive, artifact, bind, dataDir, logSweep, preview, retention, startup, tx };
}

it("previews without changes and removes only the selected automatic history", async () => {
  const f = await fixture();
  await f.bind("desk-a");
  await f.bind("desk-b");
  const original = f.artifact("desk-a");
  const startupId = history.replace("working", "needs-input");
  const startup = f.artifact("desk-a", startupId);
  f.startup.add(startupId);
  const uploadedId = history.replace("working", "uploaded");
  const upload = f.artifact("desk-a", uploadedId);
  setSessionArtifactUserAdded(f.dataDir, "desk-a", uploadedId, true);
  const hardlinkId = history.replace("working", "hardlink");
  const hardlink = f.artifact("desk-a", hardlinkId);
  linkSync(hardlink, join(f.dataDir, "keep-link"));
  const autoB = f.artifact("desk-b");
  const alternate = f.artifact("desk-b", history.replace("working", "waiting"));
  const external = join(f.dataDir, "external");
  writeFileSync(external, "kept");
  const untracked = join(ensureSessionArtifactsDir(f.dataDir, "desk-a"), "report.txt");
  writeFileSync(untracked, "report");
  const linkedId = history.replace("working", "linked");
  const linked = join(ensureSessionArtifactsDir(f.dataDir, "desk-b"), linkedId);
  symlinkSync(external, linked);
  setSessionArtifactOrigin(f.dataDir, "desk-b", linkedId, "automatic");
  const plan = await f.preview();
  expect(plan.candidateBytes).toBe(9);
  expect([original, autoB, alternate].every(existsSync)).toBe(true);
  expect(await f.retention.cleanup(target, plan.token)).toMatchObject({
    removedBytes: 9,
    skipped: [],
    errors: [],
  });
  expect([original, autoB, alternate].some(existsSync)).toBe(false);
  expect([startup, upload, hardlink, external, untracked, linked].every(existsSync)).toBe(true);
});

it("does not accept an old token after a same-id replacement", async () => {
  const f = await fixture();
  await f.bind("desk-a");
  const file = f.artifact("desk-a");
  const plan = await f.preview();
  writeFileSync(file, "new bytes");
  await expect(f.retention.cleanup(target, plan.token)).rejects.toMatchObject({
    payload: { code: "cleanup_preview_changed" },
  });
  expect(readFileSync(file, "utf8")).toBe("new bytes");
});

it("caps the preview without treating a truncated nested artifact walk as a truncated root", async () => {
  const f = await fixture();
  await f.bind("desk-a");
  await f.bind("desk-b");
  const root = ensureSessionArtifactsDir(f.dataDir, "desk-a");
  const nested = join(root, "nested");
  mkdirSync(nested);
  for (let index = 0; index <= artifactFiles.MAX_NESTED_ARTIFACT_ROWS; index++) {
    writeFileSync(join(nested, `file-${index}.txt`), "");
  }
  const rootHistory = f.artifact("desk-a");
  const nestedHistory = f.artifact("desk-a", `nested/${history}`);
  expect(artifactFiles.listSessionArtifacts(f.dataDir, "desk-a").truncated).toBe(true);
  for (let index = 0; index < 101; index++) {
    f.artifact("desk-b", history.replace("session", `session-${String(index).padStart(3, "0")}`));
  }
  const plan = await f.preview();
  expect(plan.more).toBe(true);
  expect(plan.candidates).toHaveLength(100);
  expect(plan.candidates[0]).toMatchObject({ deskId: "desk-a", artifactId: history });
  expect(plan.skipped).toEqual([]);
  expect(await f.retention.cleanup(target, plan.token)).toMatchObject({
    removedBytes: 300,
    more: true,
  });
  expect((await f.preview()).candidates).toHaveLength(2);
  expect(existsSync(rootHistory)).toBe(false);
  expect(existsSync(nestedHistory)).toBe(true);
});

it("makes bounded manual and scheduled progress on a desk with over 2,000 root files", async () => {
  const f = await fixture(1);
  await f.bind("desk-a");
  const root = ensureSessionArtifactsDir(f.dataDir, "desk-a");
  for (let index = 0; index < 2001; index++) {
    writeFileSync(join(root, `file-${index}.txt`), "");
  }
  const ids = Array.from({ length: 301 }, (_, index) =>
    history.replace("session", `session-${String(index).padStart(3, "0")}`),
  );
  const expired = (id: string) => {
    const path = join(root, id);
    writeFileSync(path, "abc");
    utimesSync(path, (NOW - DAY) / 1000, (NOW - DAY) / 1000);
    return path;
  };
  const automatic = { origin: "automatic" };
  const uploadedId = history.replace("session", "upload");
  const startupId = history.replace("session", "startup");
  const unsafeId = ` ${history}`;
  const untrackedId = history.replace("session", "untracked");
  const malformedId = history.replace("session", "malformed");
  const protectedPaths = [uploadedId, startupId, unsafeId, untrackedId, malformedId].map(expired);
  f.startup.add(startupId);
  const pending = ids.map(expired);
  writeFileSync(
    join(root, ".spur-artifacts.json"),
    JSON.stringify({
      ...Object.fromEntries([...ids].reverse().map((id) => [id, automatic])),
      [uploadedId]: { ...automatic, addedByUser: true },
      [startupId]: automatic,
      [unsafeId]: automatic,
      [malformedId]: { ...automatic, addedByUser: "yes" },
      [history.replace("session", "0-missing")]: automatic,
      [`agent-history-0-${"x".repeat(1024)}.jsonl`]: automatic,
    }),
  );

  for (const start of [0, 100]) {
    const plan = await f.preview();
    expect(plan).toMatchObject({ more: true, candidateBytes: 300, skipped: [] });
    expect(plan.candidates.map((file) => file.artifactId)).toEqual(ids.slice(start, start + 100));
    expect(await f.retention.cleanup(target, plan.token)).toMatchObject({
      removedBytes: 300,
      more: true,
      errors: [],
    });
  }
  await f.retention.sweep(NOW);
  expect(pending.slice(0, 300).some(existsSync)).toBe(false);
  expect(pending.slice(300).every(existsSync)).toBe(true);
  await f.retention.sweep(NOW);
  expect(pending.some(existsSync)).toBe(false);
  expect(protectedPaths.every(existsSync)).toBe(true);
  expect(f.logSweep).toHaveBeenNthCalledWith(1, expect.objectContaining({ removedBytes: 300 }));
  expect(f.logSweep).toHaveBeenNthCalledWith(2, expect.objectContaining({ removedBytes: 3 }));
});

it("preserves history when the provenance file is malformed or missing", async () => {
  const f = await fixture(1);
  await f.bind("desk-a");
  const historyFile = f.artifact("desk-a");
  const metadata = join(f.dataDir, "session-artifacts", "desk-a", ".spur-artifacts.json");
  writeFileSync(metadata, "{ invalid JSON");
  expect((await f.preview()).candidates).toEqual([]);
  await f.retention.sweep(NOW);
  expect(existsSync(historyFile)).toBe(true);
  rmSync(metadata);
  expect((await f.preview()).candidates).toEqual([]);
  await f.retention.sweep(NOW);
  expect(existsSync(historyFile)).toBe(true);
});

it("reports partial file errors and continues with a new preview", async () => {
  const f = await fixture();
  await f.bind("desk-a");
  const first = f.artifact("desk-a");
  const second = f.artifact("desk-a", history.replace("session", "sibling"));
  const plan = await f.preview();
  const remove = vi.spyOn(artifactFiles, "deleteSessionArtifactById");
  remove.mockImplementationOnce(() => {
    throw new Error("fixture unlink failure");
  });
  try {
    expect(await f.retention.cleanup(target, plan.token)).toMatchObject({
      removedBytes: 3,
      errors: [{ deskId: "desk-a", artifactId: history, reason: "fixture unlink failure" }],
    });
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(false);
    expect(await f.retention.cleanup(target, (await f.preview()).token)).toMatchObject({
      removedBytes: 3,
      errors: [],
    });
    expect(existsSync(first)).toBe(false);
  } finally {
    remove.mockRestore();
  }
});

it("rejects a metadata hardlink before changing either its target or its selected file", async () => {
  const f = await fixture(1);
  await f.bind("desk-a");
  const file = f.artifact("desk-a");
  f.artifact("desk-a", history.replace("working", "new"), NOW);
  const leaf = join(ensureSessionArtifactsDir(f.dataDir, "desk-a"), ".spur-artifacts.json");
  const external = join(f.dataDir, "external");
  linkSync(leaf, external);
  const before = readFileSync(external, "utf8");
  expect(await f.preview()).toMatchObject({ candidates: [], skipped: [{ deskId: "desk-a" }] });
  await f.retention.sweep(NOW);
  expect(existsSync(file)).toBe(true);
  expect(readFileSync(external, "utf8")).toBe(before);
});

it("reclaims at exact age, retains policy-null or young files, and refuses a foreign desk binding", async () => {
  const f = await fixture(1);
  await f.bind("desk-a");
  await f.bind("desk-b");
  await f.bind("desk-b", "web");
  const homeKey = `${WORKTREE_KEY_PREFIX}desk-a`;
  await f.tx((tx) =>
    tx.db
      .prepare(
        "INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(target.project, homeKey, target.taskId, new Date(NOW).toISOString()),
  );
  const expired = f.artifact("desk-a");
  const young = f.artifact("desk-a", history.replace("working", "new"), NOW - DAY + 1);
  const shared = f.artifact("desk-b");
  const desks = await f.tx((tx) => dueTaskDesks(tx, NOW, null, 1));
  expect(desks).toEqual([{ ...target, deskId: "desk-a" }]);
  const next = await f.tx((tx) => dueTaskDesks(tx, NOW, desks[0] ?? null, 1));
  expect(next).toEqual([{ ...target, deskId: "desk-b" }]);
  expect(await f.tx((tx) => dueTaskDesks(tx, NOW, next[0] ?? null, 1))).toEqual([]);
  const plan = await f.preview();
  expect(plan.skipped).toEqual([
    { deskId: "desk-b", reason: "Desk ownership conflicts or changed" },
  ]);
  await f.retention.sweep(NOW);
  expect(existsSync(expired)).toBe(false);
  expect([young, shared].every(existsSync)).toBe(true);
  expect(
    await f.tx(
      (tx) =>
        tx.db
          .prepare("SELECT task_id FROM task_bindings WHERE project_id = ? AND binding_key = ?")
          .get(target.project, homeKey)?.task_id,
    ),
  ).toBe(target.taskId);
  const disabled = f.artifact("desk-a");
  await f.archive(null, NOW - DAY);
  await f.retention.sweep(NOW);
  expect(existsSync(disabled)).toBe(true);
  expect(f.logSweep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ removedBytes: 3 }));
});
