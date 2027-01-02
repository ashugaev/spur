import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLOSEOUT_ROOTS,
  CLOSEOUT_WALK_MAX_ENTRIES,
  CloseoutCorruptError,
  closeoutDirAt,
  closeoutSettings,
  expireCloseout,
  readCloseoutManifest,
  resolveCloseoutFile,
  writeCloseoutArchive,
} from "../../src/closeout-archive.js";
import type { CloseoutRoot, ProjectConfig } from "../../src/types.js";

let base: string;
let artifacts: string;
let work: string;
let sessionDir: string;

function put(file: string, content: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

function write(
  overrides: {
    include?: string[];
    maxBytes?: number;
    roots?: Partial<Record<CloseoutRoot, string | null>>;
    completedAt?: string;
  } = {},
) {
  return writeCloseoutArchive({
    sessionDir,
    sessionId: "s1",
    project: "p",
    completedAt: overrides.completedAt ?? "2026-01-01T00:00:00.000Z",
    links: [{ label: "board-worker", url: "https://example.com/1" }],
    snapshotVersion: 3,
    headSha: "abc",
    roots: { artifacts, work, workspace: null, ...overrides.roots },
    include: overrides.include ?? ["work:**", "artifacts:**"],
    maxBytes: overrides.maxBytes ?? 1000,
  });
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "closeout-"));
  artifacts = join(base, "artifacts");
  work = join(artifacts, ".spur-work");
  sessionDir = join(base, "sessions", "s1");
  mkdirSync(work, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const paths = (m: Awaited<ReturnType<typeof write>>) =>
  m.files.map((f) => `${f.root}/${f.path}`).sort();

describe("closeout archive", () => {
  it("applies defaults", () => {
    expect(closeoutSettings(undefined)).toEqual({
      enabled: true,
      include: ["work:**", "artifacts:**"],
      maxBytes: 52428800,
      retentionDays: null,
    });
    const project = {
      closeout: { enabled: false, maxBytes: 5, retentionDays: 2 },
    } as ProjectConfig;
    expect(closeoutSettings(project)).toMatchObject({
      enabled: false,
      maxBytes: 5,
      retentionDays: 2,
    });
    expect(CLOSEOUT_ROOTS).toEqual(["artifacts", "work", "workspace"]);
    expect(closeoutDirAt("/d", { id: "i", project: "p" }, "archived")).toBe(
      "/d/sessions-archive/p/i/closeout",
    );
  });

  it("copies work and artifacts, skips metadata and dot dirs", async () => {
    put(join(work, "notes.md"), "hello");
    put(join(artifacts, "report.txt"), "r");
    put(join(artifacts, "sub", "deep.txt"), "d");
    put(join(artifacts, ".spur-artifacts.json"), "{}");
    put(join(artifacts, ".hidden", "x.txt"), "x");
    const manifest = await write();
    expect(paths(manifest)).toEqual([
      "artifacts/report.txt",
      "artifacts/sub/deep.txt",
      "work/notes.md",
    ]);
    expect(manifest.files.find((f) => f.path === "notes.md")).toMatchObject({
      bytes: 5,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
    expect(manifest.missingRoots).toEqual([]);
    expect(
      readFileSync(join(sessionDir, "closeout", "1", "files", "work", "notes.md"), "utf8"),
    ).toBe("hello");
    expect(manifest.version).toBe(1);
    expect(readCloseoutManifest(join(sessionDir, "closeout"), "s1")).toEqual({
      ...manifest,
      versions: [1],
    });
  });

  it("copies own agent-history captures only on an explicit pattern", async () => {
    put(join(artifacts, "agent-history-s1-1-a-to-b.jsonl"), "own");
    put(join(artifacts, "agent-history-s2-1-a-to-b.jsonl"), "other");
    put(join(artifacts, "keep.txt"), "k");
    const plain = await write();
    expect(paths(plain)).toEqual(["artifacts/keep.txt"]);
    const withHistory = await write({ include: ["artifacts:**", "artifacts:agent-history-*"] });
    expect(paths(withHistory)).toEqual([
      "artifacts/agent-history-s1-1-a-to-b.jsonl",
      "artifacts/keep.txt",
    ]);
  });

  it("lists over-cap files as skipped and still copies later smaller ones", async () => {
    put(join(artifacts, "a-big.bin"), "x".repeat(50));
    put(join(artifacts, "b-small.txt"), "ok");
    const manifest = await write({ maxBytes: 10 });
    expect(manifest.skipped).toEqual([
      { root: "artifacts", path: "a-big.bin", bytes: 50, reason: "max_bytes" },
    ]);
    expect(paths(manifest)).toEqual(["artifacts/b-small.txt"]);
  });

  it("never follows symlinks", async () => {
    const outside = join(base, "outside");
    put(join(outside, "secret.txt"), "s");
    symlinkSync(join(outside, "secret.txt"), join(artifacts, "link.txt"));
    symlinkSync(outside, join(artifacts, "linkdir"));
    put(join(artifacts, "real.txt"), "r");
    const manifest = await write();
    expect(paths(manifest)).toEqual(["artifacts/real.txt"]);
    expect(manifest.skipped).toEqual([]);
  });

  it("does not follow a symlink in the literal base of a pattern", async () => {
    const outside = join(base, "outside");
    put(join(outside, "secret", "a.txt"), "s");
    put(join(outside, "file.md"), "f");
    const ws = join(base, "ws");
    mkdirSync(ws, { recursive: true });
    symlinkSync(outside, join(ws, "docs"));
    symlinkSync(outside, join(ws, "sub"));
    const dirShape = await write({
      include: ["workspace:docs/secret/**"],
      roots: { workspace: ws },
    });
    expect(dirShape.files).toEqual([]);
    const fileShape = await write({ include: ["workspace:sub/file.md"], roots: { workspace: ws } });
    expect(fileShape.files).toEqual([]);
  });

  it("treats a root that is itself a symlink as missing", async () => {
    const outside = join(base, "outside-work");
    put(join(outside, "secret.md"), "s");
    const linkedWork = join(base, "linked-work");
    symlinkSync(outside, linkedWork);
    const manifest = await write({ include: ["work:**"], roots: { work: linkedWork } });
    expect(manifest.files).toEqual([]);
    expect(manifest.missingRoots).toEqual(["work"]);
    const linkedArtifacts = join(base, "linked-artifacts");
    symlinkSync(outside, linkedArtifacts);
    const second = await write({ roots: { artifacts: linkedArtifacts } });
    expect(second.missingRoots).toContain("artifacts");
    expect(second.files).toEqual([]);
  });

  it("resolves work only through a validated artifacts root", async () => {
    const other = join(base, "other-session-artifacts");
    put(join(other, ".spur-work", "secret.md"), "s");
    put(join(other, "pub.txt"), "p");
    const linked = join(base, "linked-artifacts");
    symlinkSync(other, linked);
    const viaLink = await write({ roots: { artifacts: linked, work: join(linked, ".spur-work") } });
    expect(viaLink.files).toEqual([]);
    expect(viaLink.missingRoots).toEqual(["artifacts", "work"]);

    const real = join(base, "real-artifacts");
    put(join(real, "a.txt"), "a");
    mkdirSync(real, { recursive: true });
    symlinkSync(join(other, ".spur-work"), join(real, ".spur-work"));
    const linkedWork = await write({ roots: { artifacts: real, work: join(real, ".spur-work") } });
    expect(paths(linkedWork)).toEqual(["artifacts/a.txt"]);
    expect(linkedWork.missingRoots).toEqual(["work"]);
  });

  it("lists only named roots as missing", async () => {
    expect((await write()).missingRoots).toEqual([]);
    expect((await write({ include: ["workspace:docs/**"] })).missingRoots).toEqual(["workspace"]);
    await rm(work, { recursive: true });
    expect((await write({ include: ["work:**"] })).missingRoots).toEqual(["work"]);
  });

  it("copies workspace files by pattern", async () => {
    const ws = join(base, "ws");
    put(join(ws, "docs", "a.md"), "a");
    put(join(ws, "src", "b.ts"), "b");
    const manifest = await write({ include: ["workspace:docs/**"], roots: { workspace: ws } });
    expect(paths(manifest)).toEqual(["workspace/docs/a.md"]);
  });

  it("names dot files only through a pattern that names them", async () => {
    put(join(artifacts, ".github", "x.yml"), "x");
    const manifest = await write({ include: ["artifacts:.github/**"] });
    expect(paths(manifest)).toEqual(["artifacts/.github/x.yml"]);
  });

  it("keeps reports from both roots when dependencies exhaust the walk budget", () => {
    put(join(work, "summary.md"), "w");
    put(join(artifacts, "report.md"), "a");
    for (let i = 0; i < CLOSEOUT_WALK_MAX_ENTRIES + 1; i += 1)
      put(join(work, "store", "node_modules", `f${i}.txt`), "x");
    const manifest = write({ maxBytes: 3 });
    expect(manifest.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
    expect(paths(manifest)).toEqual([
      "artifacts/report.md",
      expect.stringMatching(/^work\/store\//),
      "work/summary.md",
    ]);
    expect(existsSync(join(sessionDir, "closeout", "1", "manifest.json"))).toBe(true);
    expect(readCloseoutManifest(join(sessionDir, "closeout"), "s1")?.error).toBe(manifest.error);

    put(join(work, "vendor", "node_modules", "selected.md"), "v");
    const mixed = write({
      include: ["work:**/{vendor/node_modules,store/!(node_modules)}/*.md", "artifacts:**"],
    });
    expect(paths(mixed)).toEqual(["artifacts/report.md", "work/vendor/node_modules/selected.md"]);
    const negated = write({
      include: ["work:**/!(node_modules|{node_modules,vendor})/*.md", "artifacts:**"],
    });
    expect(paths(negated)).toEqual(["artifacts/report.md"]);
    for (const prefix of ["store/n*", "*/n*", "store/**", "**/n*", "store/**/*"]) {
      const unmatched = write({
        include: [`work:${prefix}/pkg/node_modules/**`, "artifacts:**"],
      });
      expect(unmatched.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
      expect.soft(paths(unmatched), prefix).toEqual(["artifacts/report.md"]);
    }

    const nested = "vendor/node_modules/pkg/node_modules/dep.js";
    put(join(work, nested), "d");
    for (const ancestor of ["n*", "**"]) {
      const manifest = write({
        include: ["work:store/**", `work:vendor/${ancestor}/pkg/node_modules/**`, "artifacts:**"],
        maxBytes: 2,
      });
      expect.soft(paths(manifest), ancestor).toEqual(["artifacts/report.md", `work/${nested}`]);
    }

    const pkg = join(work, "vendor", "node_modules", "pkg.md");
    mkdirSync(pkg);
    renameSync(join(work, "store", "node_modules"), join(pkg, "node_modules"));
    for (const glob of ["*/node_modules/*.md", "vendor/node_modules/*.md", "*/node_modules/*"]) {
      const shallow = write({ include: [`work:${glob}`, "artifacts:**"] });
      expect
        .soft(paths(shallow), glob)
        .toEqual(["artifacts/report.md", "work/vendor/node_modules/selected.md"]);
    }

    const large = join(work, "store", "node_modules");
    const inner = join(work, "extra", "node_modules", "pkg");
    mkdirSync(inner, { recursive: true });
    renameSync(join(pkg, "node_modules"), join(inner, "node_modules"));
    const unmatched = "work:extra/n*/pkg/node_modules/*.md";
    for (const report of ["artifacts:report.md", "artifacts:**"]) {
      const manifest = write({ include: [unmatched, report] });
      expect(manifest.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
      expect.soft(paths(manifest), report).toEqual(["artifacts/report.md"]);
    }
    for (const middle of ["pkg", "p*"]) {
      const probes = write({
        include: [unmatched, `work:vendor/n*/${middle}/node_modules/**`, "artifacts:**"],
      });
      expect(probes.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
      expect.soft(paths(probes), middle).toEqual(["artifacts/report.md", `work/${nested}`]);
    }
    renameSync(join(inner, "node_modules"), large);
    const named = write({ include: ["work:st*/node_modules/*.md", "artifacts:**"] });
    expect(named.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
    expect.soft(paths(named)).toEqual(["artifacts/report.md"]);
    for (const pkg of ["pkg", "p*"]) {
      const competing = write({
        roots: { workspace: large },
        include: [
          "work:store/n*/pkg/node_modules/**",
          `work:vendor/n*/${pkg}/node_modules/**`,
          "workspace:**",
        ],
        maxBytes: 1,
      });
      expect(competing.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
      expect.soft(paths(competing), pkg).toEqual([`work/${nested}`]);
    }
    renameSync(large, join(artifacts, "large"));
    for (const pkg of ["p*", "*", "@(pkg|lib)"]) {
      const wildcard = write({
        include: [`work:vendor/n*/${pkg}/node_modules/**`, "artifacts:**/*.md"],
      });
      expect(wildcard.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
      expect.soft(paths(wildcard), pkg).toEqual(["artifacts/report.md", `work/${nested}`]);
    }
    for (const prefix of ["*/n*", "*/*", "**/n*", "*/{n*,lib}", "*/@(n*|lib)"]) {
      const later = prefix === "*/n*" ? "artifacts:**" : "artifacts:**/*.md";
      const direct = write({
        include: [`work:${prefix}/pkg/node_modules/**`, later],
        maxBytes: 1,
      });
      expect(direct.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
      expect.soft(paths(direct), prefix).toEqual([`work/${nested}`]);
    }
    renameSync(join(artifacts, "large", "f0.txt"), join(artifacts, "f0.txt"));
    const exact = write({ include: ["artifacts:large/*.md"] });
    expect(exact.error).toBeUndefined();
    renameSync(join(artifacts, "large"), large);
    // Replace four entries with the outer node_modules, pkg, inner node_modules and file.
    for (let i = 1; i <= 4; i += 1) {
      renameSync(join(large, `f${i}.txt`), join(artifacts, `f${i}.txt`));
    }
    put(join(large, "pkg", "node_modules", "dep.js"), "d");
    const probed = write({
      include: ["work:store/{n*,**}/pkg/node_modules/**", "artifacts:report.md"],
    });
    expect(probed.error).toBeUndefined();
    expect(paths(probed)).toEqual([
      "artifacts/report.md",
      "work/store/node_modules/pkg/node_modules/dep.js",
    ]);
  });

  it("keeps dependency priority when the next directory exactly fills the remaining walk", () => {
    const outer = join(work, "vendor", "node_modules");
    put(join(outer, "dep.md"), "d");
    put(join(artifacts, "z.md"), "z");
    // Two direct work entries, then .spur-work, z.md and the generated artifacts.
    for (let i = 0; i < CLOSEOUT_WALK_MAX_ENTRIES - 5; i += 1) {
      put(join(artifacts, `f${i}.txt`), "f");
    }
    const workspace = join(base, "workspace");
    put(join(workspace, "report.md"), "r");
    const last = (selection: string) =>
      write({
        roots: { workspace },
        include: ["artifacts:*.log", selection, "workspace:*.md"],
        maxBytes: 1,
      });
    const earlier = "work:*/node_modules/*.md";
    const one = last(earlier);
    expect.soft(paths(one)).toEqual(["work/vendor/node_modules/dep.md"]);
    expect(one.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
    for (const unrelated of ["work:*/n*/pkg/node_modules/*.md", "work:*/node_modules/*.txt"]) {
      const report = last(unrelated);
      expect.soft(paths(report), unrelated).toEqual(["workspace/report.md"]);
      expect(report.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
    }
    renameSync(join(outer, "dep.md"), join(base, "dep.md"));
    const none = last(earlier);
    expect(paths(none)).toEqual(["workspace/report.md"]);
    expect(none.error).toBeUndefined();
    renameSync(join(base, "dep.md"), join(outer, "dep.md"));
    renameSync(join(artifacts, "f0.txt"), join(base, "f0.txt"));
    const two = last(earlier);
    expect(paths(two)).toEqual(["work/vendor/node_modules/dep.md"]);
    expect(two.error).toBeUndefined();
    renameSync(join(base, "f0.txt"), join(artifacts, "f0.txt"));
    const first = join(work, "empty", "node_modules");
    mkdirSync(first, { recursive: true });
    const competing = () =>
      write({
        roots: { workspace },
        include: [
          "artifacts:*.log",
          "work:empty/@(node_modules|lib)/*.md",
          "work:vendor/@(node_modules|lib)/*.md",
          "workspace:*.md",
        ],
        maxBytes: 1,
      });
    expect.soft(paths(competing())).toEqual(["work/vendor/node_modules/dep.md"]);
    put(join(first, "miss.txt"), "x");
    expect.soft(paths(competing())).toEqual(["workspace/report.md"]);
    renameSync(join(work, "empty"), join(base, "empty"));
    const include = ["work:*/node_modules/*.md", "artifacts:*.md"];
    for (const delta of [-1, 0, 1]) {
      if (delta >= 0) put(join(artifacts, `more${delta}.txt`), "x");
      const manifest = write({ include, maxBytes: 1 });
      expect.soft(paths(manifest), String(delta)).toEqual(["work/vendor/node_modules/dep.md"]);
      if (delta < 0) expect(manifest.error).toBeUndefined();
      else expect(manifest.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
    }
    renameSync(join(artifacts, "more1.txt"), join(base, "more1.txt"));
    renameSync(join(outer, "dep.md"), join(outer, "dep.txt"));
    const unmatched = write({ include });
    expect.soft(paths(unmatched)).toEqual(["artifacts/z.md"]);
    expect(unmatched.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));

    renameSync(join(outer, "dep.txt"), join(base, "dep.txt"));
    const empty = write({ include });
    expect(paths(empty)).toEqual(["artifacts/z.md"]);
    expect(empty.error).toBeUndefined();

    mkdirSync(join(outer, "pkg", "node_modules"), { recursive: true });
    renameSync(join(artifacts, "more0.txt"), join(base, "more0.txt"));
    const charged = write({ include: ["work:vendor/n*/pkg/node_modules/**", "artifacts:*.md"] });
    expect(paths(charged)).toEqual(["artifacts/z.md"]);
    expect(charged.error).toBeUndefined();
  });

  it("keeps direct reports and small named matches ahead of large wildcard searches", () => {
    const workspace = join(base, "ws");
    for (let i = 0; i < 12000; i += 1) {
      put(join(work, "store", "node_modules", `f${i}.txt`), "x");
      put(join(workspace, `f${i}.txt`), "x");
    }
    put(join(artifacts, "report.md"), "a");
    const report = write({
      roots: { workspace },
      include: ["work:store/**/pkg/node_modules/**", "workspace:*.md", "artifacts:report.md"],
    });
    expect(report.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
    expect.soft(paths(report)).toEqual(["artifacts/report.md"]);

    const nested = "vendor/node_modules/pkg/node_modules/dep.js";
    put(join(work, nested), "d");
    mkdirSync(join(work, "other"));
    renameSync(workspace, join(work, "other", "node_modules"));
    const dependency = write({
      include: [
        "work:store/**/pkg/node_modules/**",
        "work:other/**/pkg/node_modules/**",
        "work:vendor/n*/pkg/node_modules/**",
      ],
    });
    expect(dependency.error).toContain(String(CLOSEOUT_WALK_MAX_ENTRIES));
    expect.soft(paths(dependency)).toEqual([`work/${nested}`]);
  });

  it("finds wildcard siblings beside a directly selected nested dependency", () => {
    const direct = "vendor/node_modules/pkg/node_modules/dep.js";
    const sibling = "vendor/node_modules/pkg/sibling/node_modules/other.js";
    put(join(work, direct), "d");
    put(join(work, sibling), "s");
    const manifest = write({ include: ["work:vendor/n*/pkg/{node_modules,*/node_modules}/**"] });
    expect(paths(manifest)).toEqual([`work/${direct}`, `work/${sibling}`]);
  });

  it("skips empty and symlinked wildcard ancestors before a later match", () => {
    mkdirSync(join(work, "empty", "node_modules"), { recursive: true });
    mkdirSync(join(work, "linked", "node_modules"), { recursive: true });
    put(join(base, "outside", "node_modules", "other.js"), "x");
    symlinkSync(join(base, "outside"), join(work, "linked", "node_modules", "pkg"));
    const selected = "vendor/node_modules/pkg/node_modules/dep.js";
    put(join(work, selected), "d");
    const manifest = write({
      include: [
        "work:empty/n*/pkg/node_modules/**",
        "work:linked/n*/pkg/node_modules/**",
        "work:vendor/n*/pkg/node_modules/**",
      ],
    });
    expect(paths(manifest)).toEqual([`work/${selected}`]);
  });

  it("spends bytes on reports before implicitly selected dependencies", () => {
    put(join(work, "store", "node_modules", "dep.js"), "d");
    put(join(artifacts, "report.md"), "a");
    const dependency = "work/store/node_modules/dep.js";
    const tight = write({ maxBytes: 1 });
    expect(paths(tight)).toEqual(["artifacts/report.md"]);
    expect(tight.skipped).toEqual([
      { root: "work", path: "store/node_modules/dep.js", bytes: 1, reason: "max_bytes" },
    ]);
    expect(paths(write())).toEqual(["artifacts/report.md", dependency]);
  });

  it.each([
    "**/node_modules/**",
    "**/{node_modules,vendor}/**",
    "**/@(node_modules|vendor)/**",
    "**/@(node_modules|{vendor,frontend})/**",
    "**/{node_modules/**,vendor/**}",
    "**/{store/node_modules,other}/**",
    "**/{@(node_modules|frontend)/**,vendor/**}",
  ])("preserves priority for explicit dependency selection via %s", (glob) => {
    put(join(work, "store", "node_modules", "dep.js"), "d");
    put(join(artifacts, "report.md"), "a");
    const manifest = write({ include: [`work:${glob}`, "artifacts:**"], maxBytes: 1 });
    expect(paths(manifest)).toEqual(["work/store/node_modules/dep.js"]);
  });

  it.each([
    "*/node_modules/**",
    "{vendor/node_modules,store/**}/**",
    "!(store)/node_modules/**",
    "**/node_modules/**/*.js",
    "*/n*/pkg/node_modules/**",
    "*/*/pkg/node_modules/**",
    "**/vendor/*/pkg/node_modules/**",
    "vendor/**/pkg/node_modules/**",
    "**/pkg/node_modules/**",
    "**/pkg/node_modules/**/*.js",
  ])("preserves priority throughout the dependency subtree selected by %s", (glob) => {
    put(join(work, "vendor", "node_modules", "pkg", "node_modules", "dep.js"), "d");
    put(join(artifacts, "report.md"), "a");
    put(join(work, "store", "other", "node_modules", "other.txt"), "s");
    const manifest = write({ include: [`work:${glob}`, "artifacts:**"], maxBytes: 1 });
    expect(paths(manifest)).toEqual(["work/vendor/node_modules/pkg/node_modules/dep.js"]);
  });

  it("uses the first named selection even when a later literal finds the file first", () => {
    const dependency = "vendor/node_modules/pkg/node_modules/dep.js";
    put(join(work, dependency), "d");
    put(join(artifacts, "report.md"), "a");
    const include = [
      "work:**",
      "work:vendor/**/pkg/node_modules/**",
      "artifacts:**",
      `work:${dependency}`,
    ];
    expect(paths(write({ include, maxBytes: 1 }))).toEqual([`work/${dependency}`]);
    expect(paths(write({ include }))).toEqual(["artifacts/report.md", `work/${dependency}`]);
  });

  it("orders explicitly matched dependency files by path within their original include", () => {
    const dependency = "vendor/node_modules/pkg/node_modules/dep.js";
    put(join(work, dependency), "d");
    put(join(work, "zz.md"), "z");
    const include = ["work:{vendor/**/pkg/node_modules/**,zz.md}"];
    expect(paths(write({ include, maxBytes: 1 }))).toEqual([`work/${dependency}`]);
  });

  it("keeps a regular file named node_modules in its original include", () => {
    put(join(work, "node_modules"), "n");
    put(join(artifacts, "report.md"), "a");
    expect(paths(write({ maxBytes: 1 }))).toEqual(["work/node_modules"]);
  });

  it("keeps a sibling extglob branch from promoting an implicit dependency", () => {
    put(join(work, "store", "node_modules", "pkg", "vendor", "dep.js"), "d");
    put(join(artifacts, "report.md"), "a");
    const include = ["work:store/**/@(node_modules|vendor)/dep.js", "artifacts:**"];
    expect(paths(write({ include, maxBytes: 1 }))).toEqual(["artifacts/report.md"]);
  });

  it.each([
    "@(!(node_modules)|*)",
    "@(@(node_modules)x|*)",
    "?(node_modules)?*",
    "@([node_modules]|*)",
  ])("defers a dependency when no positive extglob arm names it in %s", (group) => {
    put(join(work, "store", "node_modules", "dep.js"), "d");
    put(join(artifacts, "report.md"), "a");
    const include = [`work:**/${group}/**`, "artifacts:**"];
    expect(paths(write({ include, maxBytes: 1 }))).toEqual(["artifacts/report.md"]);
    expect(paths(write({ include }))).toEqual([
      "artifacts/report.md",
      "work/store/node_modules/dep.js",
    ]);
  });

  it.each([
    "@(node_modules|*)",
    "@(@(node_modules)|*)",
    "@(!(node_modules)|node_modules)",
    "@([])]|node_modules)",
    "?(node_modules)*(suffix)",
    "?(vendor-)node_modules",
    "@(?(vendor-)node_modules?(suffix)|*)",
    "node_modules*",
  ])("prioritizes a dependency named by a matching positive pattern in %s", (group) => {
    put(join(work, "store", "node_modules", "dep.js"), "d");
    put(join(artifacts, "report.md"), "a");
    const include = [`work:**/${group}/**`, "artifacts:**"];
    expect(paths(write({ include, maxBytes: 1 }))).toEqual(["work/store/node_modules/dep.js"]);
  });

  it("treats a leading hash in a dependency selection as a literal", () => {
    put(join(work, "#vendor", "node_modules", "pkg", "dep.js"), "d");
    put(join(artifacts, "report.md"), "a");
    const include = ["work:#vendor/node_modules/**", "artifacts:**"];
    expect(paths(write({ include, maxBytes: 1 }))).toEqual([
      "work/#vendor/node_modules/pkg/dep.js",
    ]);
  });

  it("defers wildcard matches alongside similarly named alternatives", () => {
    put(join(work, "store", "node_modules", "dep.js"), "d");
    put(join(artifacts, "report.md"), "a");
    for (const group of ["{not_node_modules,node_modules-old,*}", "@(not_node_modules|*)"]) {
      const include = [`work:**/${group}/**`, "artifacts:**"];
      expect(paths(write({ include, maxBytes: 1 }))).toEqual(["artifacts/report.md"]);
    }
  });

  it.each(["dep.js", "pkg/node_modules/dep.js"])(
    "defers dependencies reached only by a broad alternative: %s",
    (path) => {
      put(join(work, "vendor", "node_modules", path), "d");
      put(join(artifacts, "report.md"), "a");
      const include = ["work:{*/node_modules/*.md,**/*.js}", "artifacts:**"];
      expect(paths(write({ include, maxBytes: 1 }))).toEqual(["artifacts/report.md"]);
      expect(paths(write({ include }))).toEqual([
        "artifacts/report.md",
        `work/vendor/node_modules/${path}`,
      ]);
    },
  );

  it("removes stale temp dirs and keeps one version per write", async () => {
    const closeoutDir = join(sessionDir, "closeout");
    mkdirSync(join(closeoutDir, ".tmp-stale", "files"), { recursive: true });
    writeFileSync(join(closeoutDir, ".tmp-stale", "files", "x"), "x");
    put(join(artifacts, "one.txt"), "1");
    const first = await write();
    expect(existsSync(join(closeoutDir, ".tmp-stale"))).toBe(false);
    await rm(join(artifacts, "one.txt"));
    put(join(artifacts, "two.txt"), "2");
    const second = await write();
    expect([first.version, second.version]).toEqual([1, 2]);
    expect(paths(second)).toEqual(["artifacts/two.txt"]);
    expect(readCloseoutManifest(closeoutDir, "s1")?.versions).toEqual([1, 2]);
    expect(readCloseoutManifest(closeoutDir, "s1")?.version).toBe(2);
    expect(paths(readCloseoutManifest(closeoutDir, "s1", 1) as typeof first)).toEqual([
      "artifacts/one.txt",
    ]);
    expect(readCloseoutManifest(closeoutDir, "s1", 3)).toBeNull();
    expect(existsSync(join(closeoutDir, "1", "files", "artifacts", "one.txt"))).toBe(true);
    expect(resolveCloseoutFile(closeoutDir, "artifacts/one.txt")).toBeNull();
    expect(resolveCloseoutFile(closeoutDir, "artifacts/one.txt", 1)).toMatchObject({ size: 1 });
    expect(resolveCloseoutFile(closeoutDir, "artifacts/two.txt")).toMatchObject({ size: 1 });
    expect(resolveCloseoutFile(closeoutDir, "artifacts/two.txt", 9)).toBeNull();
  });

  it("throws CloseoutCorruptError for a corrupt manifest", () => {
    const dir = join(sessionDir, "closeout");
    put(join(dir, "1", "manifest.json"), "{nope");
    expect(() => readCloseoutManifest(dir, "s1")).toThrow(CloseoutCorruptError);
    put(join(dir, "1", "manifest.json"), '{"version":1,"sessionId":"other"}');
    expect(() => readCloseoutManifest(dir, "s1")).toThrow(CloseoutCorruptError);
    expect(readCloseoutManifest(join(base, "none"), "s1")).toBeNull();
  });

  it("resolves files under closeout/files only", async () => {
    put(join(artifacts, "a.txt"), "a");
    await write();
    const dir = join(sessionDir, "closeout");
    expect(resolveCloseoutFile(dir, "artifacts/a.txt")).toMatchObject({ size: 1, name: "a.txt" });
    expect(resolveCloseoutFile(dir, "artifacts/../manifest.json")).toBeNull();
    expect(resolveCloseoutFile(dir, "bogus/a.txt")).toBeNull();
    expect(resolveCloseoutFile(dir, "artifacts")).toBeNull();
    expect(resolveCloseoutFile(dir, "artifacts/missing")).toBeNull();
    symlinkSync(join(dir, "1", "manifest.json"), join(dir, "1", "files", "artifacts", "esc"));
    expect(resolveCloseoutFile(dir, "artifacts/esc")).toBeNull();
  });

  it("expires each version by its own completedAt and keeps manifests", async () => {
    put(join(artifacts, "a.txt"), "a");
    await write({ completedAt: "2026-01-01T00:00:00.000Z" });
    await write({ completedAt: "2026-01-10T00:00:00.000Z" });
    const dir = join(sessionDir, "closeout");
    const day = 86_400_000;
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    expect(expireCloseout(dir, "s1", 5, start + day)).toBe(0);
    expect(expireCloseout(dir, "s1", 5, start + 6 * day)).toBe(1);
    expect(existsSync(join(dir, "1", "files"))).toBe(false);
    expect(existsSync(join(dir, "2", "files"))).toBe(true);
    expect(readCloseoutManifest(dir, "s1", 1)?.expiredAt).toBeTruthy();
    expect(readCloseoutManifest(dir, "s1", 2)?.expiredAt).toBeUndefined();
    expect(expireCloseout(dir, "s1", 5, start + 7 * day)).toBe(0);
    expect(resolveCloseoutFile(dir, "artifacts/a.txt", 1)).toBeNull();
    expect(resolveCloseoutFile(dir, "artifacts/a.txt", 2)).not.toBeNull();
    expect(expireCloseout(dir, "s1", 5, start + 20 * day)).toBe(1);
  });
});
