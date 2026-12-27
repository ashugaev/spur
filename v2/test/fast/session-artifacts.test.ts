import type * as fs from "node:fs";
import { type Mode, type PathLike, existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Simulates a dir owned by another uid: chmod fails with EPERM, so it stays locked.
const chmodState = vi.hoisted(() => ({ lockedPath: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    chmodSync: (path: PathLike, mode: Mode) => {
      if (chmodState.lockedPath !== null && String(path) === chmodState.lockedPath) {
        throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${path}'`), {
          code: "EPERM",
        });
      }
      actual.chmodSync(path, mode);
    },
  };
});
import {
  MAX_NESTED_ARTIFACT_ROWS,
  SESSION_WORK_DIR,
  deleteSessionArtifactById,
  deleteSessionArtifactsDir,
  deleteSessionArtifactsExcept,
  ensureSessionWorkDir,
  listSessionArtifacts,
  parseArtifactRelativePath,
  readSessionArtifact,
  setSessionArtifactOrigin,
  setSessionArtifactUserAdded,
  sessionArtifactsDir,
  withSessionArtifactInstructions,
} from "../../src/session-artifacts.js";
import { StoreService } from "../../src/stores.js";
import { createTempDir } from "../helpers/common.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function newDataDir(): Promise<string> {
  const dir = await createTempDir("spur-artifacts-");
  tempDirs.push(dir);
  return dir;
}

describe("session artifact origins", () => {
  it("defaults ad-hoc artifacts to agent-owned and preserves automatic plus user-added metadata", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-a1";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "report.txt"), "hello", "utf8");
    await writeFile(join(dir, "agent-history.jsonl"), '{"ok":true}\n', "utf8");
    await writeFile(join(dir, "uploaded.png"), "png", "utf8");

    setSessionArtifactOrigin(dataDir, sessionId, "agent-history.jsonl", "automatic");
    setSessionArtifactUserAdded(dataDir, sessionId, "uploaded.png", true);

    expect(listSessionArtifacts(dataDir, sessionId).artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "report.txt",
          origin: "intentional",
          addedByUser: false,
        }),
        expect.objectContaining({
          id: "agent-history.jsonl",
          origin: "automatic",
          addedByUser: false,
        }),
        expect.objectContaining({
          id: "uploaded.png",
          origin: "intentional",
          addedByUser: true,
        }),
      ]),
    );
  });

  it("classifies user-added attachments by mime type", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-a2";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "shot.png"), "png-bytes", "utf8");
    await writeFile(join(dir, "report.pdf"), "%PDF", "utf8");
    await writeFile(join(dir, "notes.txt"), "hello", "utf8");

    setSessionArtifactUserAdded(dataDir, sessionId, "shot.png", true);
    setSessionArtifactUserAdded(dataDir, sessionId, "report.pdf", true);
    setSessionArtifactUserAdded(dataDir, sessionId, "notes.txt", true);

    expect(listSessionArtifacts(dataDir, sessionId).artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "shot.png", kind: "image", addedByUser: true }),
        expect.objectContaining({ id: "report.pdf", kind: "download", addedByUser: true }),
        expect.objectContaining({ id: "notes.txt", kind: "text", addedByUser: true }),
      ]),
    );
  });
});

describe("session artifact kinds", () => {
  it("classifies text extensions as text and binary as download", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-a1";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "notes.txt"), "hello", "utf8");
    await writeFile(join(dir, "report.imd"), "# Title", "utf8");
    await writeFile(join(dir, "app.log"), "line", "utf8");
    await writeFile(join(dir, "readme.md"), "# Readme", "utf8");
    await writeFile(join(dir, "config.json"), "{}", "utf8");
    await writeFile(join(dir, "report.html"), "<h1>Report</h1>", "utf8");
    await writeFile(join(dir, "legacy.htm"), "<h1>Legacy</h1>", "utf8");
    await writeFile(join(dir, "data.bin"), "\x00\x01", "utf8");

    const artifacts = listSessionArtifacts(dataDir, sessionId).artifacts;
    const byId = Object.fromEntries(artifacts.map((artifact) => [artifact.id, artifact]));

    expect(byId["notes.txt"]).toMatchObject({
      kind: "text",
      mimeType: "text/plain; charset=utf-8",
    });
    expect(byId["report.imd"]).toMatchObject({
      kind: "text",
      mimeType: "text/plain; charset=utf-8",
    });
    expect(byId["app.log"]).toMatchObject({
      kind: "text",
      mimeType: "text/plain; charset=utf-8",
    });
    expect(byId["readme.md"]).toMatchObject({
      kind: "text",
      mimeType: "text/markdown; charset=utf-8",
    });
    expect(byId["config.json"]).toMatchObject({
      kind: "text",
      mimeType: "application/json",
    });
    expect(byId["report.html"]).toMatchObject({
      kind: "text",
      mimeType: "text/html; charset=utf-8",
    });
    expect(byId["legacy.htm"]).toMatchObject({
      kind: "text",
      mimeType: "text/html; charset=utf-8",
    });
    expect(byId["data.bin"]).toMatchObject({
      kind: "download",
      mimeType: "application/octet-stream",
    });
  });
});

describe("nested artifact listing", () => {
  it("lists files in subfolders under their relative path", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-nested-1";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(join(dir, "design"), { recursive: true });
    await writeFile(join(dir, "design", "design-spec.md"), "# Spec", "utf8");
    await writeFile(join(dir, "shot.png"), "png", "utf8");

    const { artifacts, truncated } = listSessionArtifacts(dataDir, sessionId);
    expect(truncated).toBe(false);
    const byId = Object.fromEntries(artifacts.map((artifact) => [artifact.id, artifact]));
    expect(byId["design/design-spec.md"]).toMatchObject({
      id: "design/design-spec.md",
      name: "design/design-spec.md",
    });
    expect(byId["shot.png"]).toMatchObject({ id: "shot.png", name: "shot.png" });
  });

  it("keys origin metadata by relative path", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-nested-2";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(join(dir, "design"), { recursive: true });
    await writeFile(join(dir, "design", "design-spec.md"), "# Spec", "utf8");

    setSessionArtifactOrigin(dataDir, sessionId, "design/design-spec.md", "automatic");
    setSessionArtifactUserAdded(dataDir, sessionId, "design/design-spec.md", true);

    const { artifacts } = listSessionArtifacts(dataDir, sessionId);
    expect(artifacts).toEqual([
      expect.objectContaining({
        id: "design/design-spec.md",
        origin: "automatic",
        addedByUser: true,
      }),
    ]);
  });

  it("terminates on a symlink loop and lists each file once", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-loop";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(join(dir, "loop"), { recursive: true });
    await writeFile(join(dir, "loop", "file.txt"), "hi", "utf8");
    await symlink(join(dir, "loop"), join(dir, "loop", "self"), "dir");

    const { artifacts, truncated } = listSessionArtifacts(dataDir, sessionId);
    expect(truncated).toBe(false);
    expect(artifacts.map((artifact) => artifact.id)).toEqual(["loop/file.txt"]);
  });

  it("skips a symlink that points outside the artifacts root", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-escape";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    const outside = join(dataDir, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.txt"), "secret", "utf8");
    await symlink(join(outside, "secret.txt"), join(dir, "evil"), "file");

    const { artifacts } = listSessionArtifacts(dataDir, sessionId);
    expect(artifacts.map((artifact) => artifact.id)).not.toContain("evil");
  });

  it("lists each root file once when a symlink points at the artifacts root", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-self-root";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "x.md"), "hi", "utf8");
    await symlink(dir, join(dir, "self"), "dir");

    const { artifacts } = listSessionArtifacts(dataDir, sessionId);
    expect(artifacts.map((artifact) => artifact.id)).toEqual(["x.md"]);
  });

  it("lists a directory reachable by two paths under both paths", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-sibling-alias";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(join(dir, "reports", "2026-08"), { recursive: true });
    await writeFile(join(dir, "reports", "2026-08", "summary.md"), "hi", "utf8");
    await symlink(join(dir, "reports", "2026-08"), join(dir, "latest"), "dir");

    const { artifacts, truncated } = listSessionArtifacts(dataDir, sessionId);
    expect(truncated).toBe(false);
    expect(artifacts.map((artifact) => artifact.id).sort()).toEqual([
      "latest/summary.md",
      "reports/2026-08/summary.md",
    ]);
  });

  it("terminates on a two-way symlink alias without duplicating a row", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-cross-symlink";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(join(dir, "a"), { recursive: true });
    await mkdir(join(dir, "b"), { recursive: true });
    await writeFile(join(dir, "a", "a-file.txt"), "a", "utf8");
    await writeFile(join(dir, "b", "b-file.txt"), "b", "utf8");
    await symlink(join(dir, "b"), join(dir, "a", "link-to-b"), "dir");
    await symlink(join(dir, "a"), join(dir, "b", "link-to-a"), "dir");

    const { artifacts, truncated } = listSessionArtifacts(dataDir, sessionId);
    expect(truncated).toBe(false);
    const ids = artifacts.map((artifact) => artifact.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("lists every depth-1 file when the nested walk truncates", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-depth1-uncapped";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });

    const depth1Count = 400;
    for (let index = 0; index < depth1Count; index++) {
      await writeFile(join(dir, `root-${String(index).padStart(4, "0")}.txt`), "x", "utf8");
    }
    const nestedDirs = 10;
    const filesPerDir = 500; // 5,000 nested files total, well past both nested budgets
    for (let dirIndex = 0; dirIndex < nestedDirs; dirIndex++) {
      const nestedDir = join(dir, `nested-${dirIndex}`);
      await mkdir(nestedDir, { recursive: true });
      for (let fileIndex = 0; fileIndex < filesPerDir; fileIndex++) {
        await writeFile(join(nestedDir, `f-${fileIndex}.txt`), "x", "utf8");
      }
    }

    const { artifacts, truncated } = listSessionArtifacts(dataDir, sessionId);
    expect(truncated).toBe(true);
    const depth1Ids = artifacts.filter((artifact) => !artifact.id.includes("/"));
    expect(depth1Ids).toHaveLength(depth1Count);
    const nestedIds = artifacts.filter((artifact) => artifact.id.includes("/"));
    expect(nestedIds).toHaveLength(MAX_NESTED_ARTIFACT_ROWS);
  });

  it("caps nested rows and reports truncation", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-nested-cap";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    const nestedDir = join(dir, "nested");
    await mkdir(nestedDir, { recursive: true });
    const nestedCount = MAX_NESTED_ARTIFACT_ROWS + 50;
    for (let index = 0; index < nestedCount; index++) {
      await writeFile(join(nestedDir, `f-${String(index).padStart(4, "0")}.txt`), "x", "utf8");
    }

    const { artifacts, truncated } = listSessionArtifacts(dataDir, sessionId);
    expect(truncated).toBe(true);
    expect(artifacts).toHaveLength(MAX_NESTED_ARTIFACT_ROWS);

    const smallDataDir = await newDataDir();
    const smallSessionId = "api-nested-small";
    const smallDir = sessionArtifactsDir(smallDataDir, smallSessionId);
    await mkdir(join(smallDir, "notes"), { recursive: true });
    for (let index = 0; index < 3; index++) {
      await writeFile(join(smallDir, `root-${index}.txt`), "x", "utf8");
    }
    for (let index = 0; index < 7; index++) {
      await writeFile(join(smallDir, "notes", `n-${index}.txt`), "x", "utf8");
    }
    const small = listSessionArtifacts(smallDataDir, smallSessionId);
    expect(small.truncated).toBe(false);
    expect(small.artifacts).toHaveLength(10);
  });

  it("never lists the agent work dir or charges it against nested budgets", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-work-1";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    const workDir = ensureSessionWorkDir(dataDir, sessionId);
    expect(workDir).toBe(join(dir, ".spur-work"));
    expect(existsSync(workDir)).toBe(true);

    await mkdir(join(workDir, "deep"), { recursive: true });
    await mkdir(join(workDir, "bulk"), { recursive: true });
    await mkdir(join(dir, "design"), { recursive: true });
    await writeFile(join(workDir, "plan.md"), "plan", "utf8");
    await writeFile(join(workDir, "deep", "notes.txt"), "notes", "utf8");
    for (let index = 0; index < MAX_NESTED_ARTIFACT_ROWS + 1; index++) {
      await writeFile(join(workDir, "bulk", `b-${index}.txt`), "x", "utf8");
    }
    await writeFile(join(dir, "shot.png"), "png", "utf8");
    await writeFile(join(dir, "design", "design-spec.md"), "spec", "utf8");

    const result = listSessionArtifacts(dataDir, sessionId);
    const ids = result.artifacts.map((artifact) => artifact.id).sort();
    expect(ids).toEqual(["design/design-spec.md", "shot.png"]);
    expect(result.truncated).toBe(false);
    expect(ids.some((id) => id.startsWith(".spur-work"))).toBe(false);
  });

  it("never lists the session store and removes it with the artifacts dir", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-store-1";
    const store = new StoreService({
      dataDir,
      readSession: (id) => (id === sessionId ? { id, status: "running" } : null),
    });
    await store.set(`session:${sessionId}`, "notes", "n1", { text: "hi" });
    const file = join(sessionArtifactsDir(dataDir, sessionId), SESSION_WORK_DIR, "data.sqlite");
    expect(existsSync(file)).toBe(true);
    expect(listSessionArtifacts(dataDir, sessionId).artifacts).toEqual([]);

    deleteSessionArtifactsDir(dataDir, sessionId);
    expect(existsSync(file)).toBe(false);
  });
});

describe("session artifact instructions", () => {
  it("tells agents artifacts are for human review and service files go to the work dir", () => {
    const out = withSessionArtifactInstructions("Do X");
    expect(out.startsWith("Do X\n\nSession artifacts:\n")).toBe(true);
    expect(out).toContain("put only final files meant for user review there");
    expect(out).toContain("`$SPUR_SESSION_WORK_DIR`");
    expect(out).toContain("plans, drafts, specs, task memory, scratch logs");
    expect(out).not.toContain("temporary session-owned files");
  });

  it("leaves a prompt that already references the artifacts dir unchanged", () => {
    const input = "x $SPUR_SESSION_ARTIFACTS_DIR y";
    expect(withSessionArtifactInstructions(input)).toBe(input);
  });
});

describe("artifact id validation", () => {
  it("rejects traversal, absolute, backslash and NUL artifact ids", () => {
    const badIds = [
      "../escape",
      "/etc/passwd",
      "a\\b",
      `a${"\u0000"}b`,
      ".spur-artifacts.json",
      ".",
      "..",
      "",
      "a//b",
    ];
    for (const badId of badIds) {
      expect(parseArtifactRelativePath(badId)).toBeNull();
    }
  });

  it("refuses to read a symlink that resolves outside the artifacts root", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-read-escape";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    const outside = join(dataDir, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "passwd"), "root:x", "utf8");
    await symlink(join(outside, "passwd"), join(dir, "evil"), "file");

    expect(readSessionArtifact(dataDir, sessionId, "evil")).toBeNull();
  });
});

describe("session artifact cleanup", () => {
  it("deletes nested files and prunes emptied directories", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-cleanup-1";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(join(dir, "design"), { recursive: true });
    await mkdir(join(dir, "notes"), { recursive: true });
    await mkdir(join(dir, "deep", "a", "b"), { recursive: true });
    await writeFile(join(dir, "shot.png"), "png", "utf8");
    await writeFile(join(dir, "design", "design-spec.md"), "spec", "utf8");
    await writeFile(join(dir, "notes", "scratch.md"), "scratch", "utf8");
    await writeFile(join(dir, "deep", "a", "b", "buried.md"), "buried", "utf8");

    deleteSessionArtifactsExcept(dataDir, sessionId, ["shot.png"]);

    const { artifacts } = listSessionArtifacts(dataDir, sessionId);
    expect(artifacts.map((artifact) => artifact.id)).toEqual(["shot.png"]);
    // The invariant this cleanup owns: no emptied directory is left behind, at any depth.
    expect(existsSync(join(dir, "design"))).toBe(false);
    expect(existsSync(join(dir, "notes"))).toBe(false);
    expect(existsSync(join(dir, "deep"))).toBe(false);
    expect(existsSync(join(dir, "deep", "a"))).toBe(false);
    expect(existsSync(join(dir, "deep", "a", "b"))).toBe(false);
  });

  it("keeps the directory holding a nested kept file", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-cleanup-2";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(join(dir, "design"), { recursive: true });
    await mkdir(join(dir, "notes"), { recursive: true });
    await writeFile(join(dir, "design", "design-spec.md"), "spec", "utf8");
    await writeFile(join(dir, "design", "scratch.md"), "scratch", "utf8");
    await writeFile(join(dir, "notes", "old.md"), "old", "utf8");

    deleteSessionArtifactsExcept(dataDir, sessionId, ["design/design-spec.md"]);

    const { artifacts } = listSessionArtifacts(dataDir, sessionId);
    expect(artifacts.map((artifact) => artifact.id)).toEqual(["design/design-spec.md"]);
    // "design/" is kept — it still holds the kept file — but "notes/" is emptied and pruned.
    expect(existsSync(join(dir, "design"))).toBe(true);
    expect(existsSync(join(dir, "design", "design-spec.md"))).toBe(true);
    expect(existsSync(join(dir, "design", "scratch.md"))).toBe(false);
    expect(existsSync(join(dir, "notes"))).toBe(false);
  });
});

describe.skipIf(process.getuid?.() === 0)("session artifact cleanup with read-only dirs", () => {
  async function seedReadOnlyTree(dataDir: string, sessionId: string): Promise<string> {
    const dir = sessionArtifactsDir(dataDir, sessionId);
    const cache = join(dir, "handoff", "back", ".pytest_cache");
    await mkdir(join(cache, "v"), { recursive: true });
    await writeFile(join(cache, ".gitignore"), "*\n", "utf8");
    await writeFile(join(cache, "v", "lastfailed"), "{}", "utf8");
    await writeFile(join(dir, "shot.png"), "png", "utf8");
    await chmod(join(cache, "v"), 0o500);
    await chmod(cache, 0o555);
    return dir;
  }

  it("removes the whole dir despite a read-only nested dir (EACCES on unlink)", async () => {
    const dataDir = await newDataDir();
    const dir = await seedReadOnlyTree(dataDir, "ro-1");

    expect(() => deleteSessionArtifactsDir(dataDir, "ro-1")).not.toThrow();
    expect(existsSync(dir)).toBe(false);
  });

  it("removes non-kept files under a read-only nested dir", async () => {
    const dataDir = await newDataDir();
    const dir = await seedReadOnlyTree(dataDir, "ro-2");

    expect(() => deleteSessionArtifactsExcept(dataDir, "ro-2", ["shot.png"])).not.toThrow();
    expect(existsSync(join(dir, "shot.png"))).toBe(true);
    expect(existsSync(join(dir, "handoff"))).toBe(false);
  });

  it("removes what it can and does not throw when a locked dir cannot be chmod'd", async () => {
    const dataDir = await newDataDir();
    const dir = await seedReadOnlyTree(dataDir, "ro-3");
    const cache = join(dir, "handoff", "back", ".pytest_cache");
    await writeFile(join(dir, "handoff", "back", "conftest.py"), "x", "utf8");
    chmodState.lockedPath = cache;
    try {
      expect(() => deleteSessionArtifactsDir(dataDir, "ro-3")).not.toThrow();
    } finally {
      chmodState.lockedPath = null;
      await chmod(cache, 0o755);
    }
    expect(existsSync(join(dir, "shot.png"))).toBe(false);
    expect(existsSync(join(dir, "handoff", "back", "conftest.py"))).toBe(false);
    expect(existsSync(join(cache, ".gitignore"))).toBe(true);
  });
});

describe("deleteSessionArtifactById", () => {
  it("removes one file and its metadata entry, leaving siblings untouched", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-del-1";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "agent-history-a.jsonl"), "a\n", "utf8");
    await writeFile(join(dir, "agent-history-b.jsonl"), "b\n", "utf8");
    await writeFile(join(dir, "report.md"), "keep", "utf8");
    setSessionArtifactOrigin(dataDir, sessionId, "agent-history-a.jsonl", "automatic");
    setSessionArtifactOrigin(dataDir, sessionId, "agent-history-b.jsonl", "automatic");

    expect(deleteSessionArtifactById(dataDir, sessionId, "agent-history-a.jsonl")).toBe(true);

    const { artifacts } = listSessionArtifacts(dataDir, sessionId);
    expect(artifacts.map((artifact) => artifact.id).sort()).toEqual([
      "agent-history-b.jsonl",
      "report.md",
    ]);
    // The surviving sibling keeps its "automatic" metadata: only the deleted id's entry goes.
    expect(artifacts.find((artifact) => artifact.id === "agent-history-b.jsonl")?.origin).toBe(
      "automatic",
    );
    const metadata = JSON.parse(
      await readFile(join(dir, ".spur-artifacts.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(metadata)).toEqual(["agent-history-b.jsonl"]);
  });

  it("returns false for a missing id, a traversal id, and a directory", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-del-2";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(join(dir, "design"), { recursive: true });
    await writeFile(join(dataDir, "outside.txt"), "outside", "utf8");

    expect(deleteSessionArtifactById(dataDir, sessionId, "nope.jsonl")).toBe(false);
    expect(deleteSessionArtifactById(dataDir, sessionId, "../outside.txt")).toBe(false);
    expect(deleteSessionArtifactById(dataDir, sessionId, "design")).toBe(false);
    expect(existsSync(join(dataDir, "outside.txt"))).toBe(true);
    expect(existsSync(join(dir, "design"))).toBe(true);
  });

  it("never follows a symlink out of the artifacts root", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-del-3";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dataDir, "secret.txt"), "secret", "utf8");
    await symlink(join(dataDir, "secret.txt"), join(dir, "agent-history-link.jsonl"));

    expect(deleteSessionArtifactById(dataDir, sessionId, "agent-history-link.jsonl")).toBe(false);
    expect(existsSync(join(dataDir, "secret.txt"))).toBe(true);
  });

  it("does not roll back a staged name replaced with an earlier artifact", async () => {
    const dataDir = await newDataDir();
    const sessionId = "api-rollback";
    const dir = sessionArtifactsDir(dataDir, sessionId);
    await mkdir(dir, { recursive: true });
    const staged = join(dir, "staged.txt");
    const prior = join(dir, "prior.txt");
    await writeFile(staged, "new");
    const identity = await stat(staged);
    await writeFile(prior, "old");
    await rename(staged, join(dir, "moved.txt"));
    await symlink(prior, staged);
    expect(deleteSessionArtifactById(dataDir, sessionId, "staged.txt", identity)).toBe(false);
    expect(await readFile(prior, "utf8")).toBe("old");
    expect(await readFile(staged, "utf8")).toBe("old");
    expect(deleteSessionArtifactById(dataDir, sessionId, "moved.txt", identity)).toBe(true);
  });
});

describe("withSessionArtifactInstructions snippet bullet", () => {
  const SNIPPET_BULLET_PATH = "snippet.$SPUR_SESSION.<id>.html";

  it("adds the snippet bullet and then the pages bullet, after the existing artifact bullets", () => {
    const text = withSessionArtifactInstructions("Do the task.");
    expect(text.startsWith("Do the task.\n\nSession artifacts:\n")).toBe(true);
    expect(text.split(SNIPPET_BULLET_PATH)).toHaveLength(2);
    expect(text.split("[spur-action v1]")).toHaveLength(2);
    expect(text).not.toContain("spur-snippet-action");
    expect(text).toContain('"$SPUR_SESSION_TOOL_DIR/spur" db session:$SPUR_SESSION done <id>');
    expect(text).toContain('"$SPUR_SESSION_TOOL_DIR/spur" db session:$SPUR_SESSION fail <id>');
    expect(text).not.toMatch(/`spur (db|page) /);
    expect(text).toContain("https://raw.githubusercontent.com/ashugaev/spur/main/docs/snippets.md");
    const lines = text.split("\n");
    expect(lines[lines.length - 2]).toContain(SNIPPET_BULLET_PATH);
    expect(lines[lines.length - 1]).toContain('"$SPUR_SESSION_TOOL_DIR/spur" page create <id>');
    expect(lines[lines.length - 1]).toContain(
      "https://raw.githubusercontent.com/ashugaev/spur/main/docs/pages.md",
    );
    expect(lines.filter((line) => line.includes("snippet."))).toHaveLength(1);
  });

  it("is idempotent on a prompt that already carries the block", () => {
    const once = withSessionArtifactInstructions("Do the task.");
    expect(withSessionArtifactInstructions(once)).toBe(once);
  });
});
