import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfigText } from "../../src/config.js";
import {
  buildIsolatedProjectConfig,
  isolatedTelegramProjectBoundary,
  projectUsesCurrentRepository,
  writeIsolatedProjectConfig,
} from "../../src/isolated-project-config.js";

function createRepo(prefix: string): string {
  const repoDir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Spur Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "spur@example.com"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
  return repoDir;
}

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("isolated project config", () => {
  it("discards an inherited Telegram default with stripped production sources", () => {
    const root = mkdtempSync(join(tmpdir(), "spur-isolated-default-"));
    cleanupPaths.push(root);
    const output = buildIsolatedProjectConfig(
      `telegram: {defaultSource: {projectId: operator, sourceId: prod}}\nprojects: {test: {path: ${root}}}`,
      root,
    );
    expect(parseConfigText(join(root, "isolated.yaml"), output).telegram).toBeUndefined();
    expect(output).not.toContain("operator");
  });
  it("skips env resolution for unknown selection and rejects invalid declared Telegram paths", () => {
    const repoDir = createRepo("spur-isolated-project-boundary-");
    cleanupPaths.push(repoDir);
    const input = join(repoDir, "spur.yaml");
    writeFileSync(
      input,
      `projects:\n  test:\n    sources: {prod: {type: telegram, token: '\${ABSENT_TELEGRAM_TOKEN}'}}\n`,
    );
    expect(isolatedTelegramProjectBoundary(input, "unknown")).toEqual({
      selected: false,
      configuredTokens: [],
    });
    expect(() => isolatedTelegramProjectBoundary(input, "test")).toThrow(
      "Invalid isolated Telegram project path",
    );
  });
  it("repins explicit tilde project, preserves defaults, disables nested automatic sidecars", () => {
    const repoDir = createRepo("spur-isolated-project-config-");
    cleanupPaths.push(repoDir);
    const output = buildIsolatedProjectConfig(
      `projects:\n  api:\n    path: ~/project\n    defaultAgent: claude\n    defaultModels: {claude: sonnet}\n    sidecars:\n      isolated-daemon: {command: daemon, autoStart: true}\n      isolated-ui: {command: ui, autoStart: true}\n  other:\n    path: /tmp/other\n    sources: {prod: {type: github}}\n`,
      repoDir,
      "feature/current",
      {
        project: "api",
        telegram: { token: "fake", chatId: -123, allowedUsers: [456], allowedChats: [-123] },
      },
    );
    const parsed = parseYaml(output);
    expect(parsed.projects.api.path).toBe(repoDir);
    expect(parsed.projects.api.defaultBranch).toBe("feature/current");
    expect(parsed.projects.api.defaultModels).toEqual({ claude: "sonnet" });
    expect(parsed.projects.api.sources["tg-dev"].autoSpawn).toEqual({
      enabled: true,
      project: "api",
      agent: "claude",
      selfDestruct: { enabled: false },
    });
    expect(parsed.projects.api.sidecars["isolated-daemon"].autoStart).toBe(false);
    expect(parsed.projects.api.sidecars["isolated-ui"].autoStart).toBe(false);
    expect(parsed.projects.other.sources).toBeUndefined();
    expect(() =>
      buildIsolatedProjectConfig("projects: {}", repoDir, undefined, { project: "missing" }),
    ).toThrow("Unknown isolated project");
  });
  it("drops checkoutSync from every project", () => {
    const repoDir = createRepo("spur-isolated-checkout-sync-");
    cleanupPaths.push(repoDir);
    const output = buildIsolatedProjectConfig(
      `projects:\n  api:\n    path: /tmp/api\n    checkoutSync: {enabled: true}\n  other:\n    path: /tmp/other\n    checkoutSync: {enabled: true, intervalMinutes: 10}\n`,
      repoDir,
      undefined,
      { project: "api" },
    );
    expect(output).not.toContain("checkoutSync");
    const unselected = buildIsolatedProjectConfig(
      `projects:\n  other:\n    path: /tmp/other\n    checkoutSync: {enabled: true}\n`,
      repoDir,
    );
    expect(unselected).not.toContain("checkoutSync");
  });
  it("matches projects that use the current repository", () => {
    const repoDir = createRepo("spur-isolated-project-config-");
    cleanupPaths.push(repoDir);

    expect(projectUsesCurrentRepository(repoDir, repoDir)).toBe(true);

    const otherRepoDir = createRepo("spur-isolated-project-config-other-");
    cleanupPaths.push(otherRepoDir);
    expect(projectUsesCurrentRepository(repoDir, otherRepoDir)).toBe(false);
  });

  it("rewrites matching projects to the current worktree and shared symlinks", () => {
    const repoDir = createRepo("spur-isolated-project-config-");
    cleanupPaths.push(repoDir);

    const output = buildIsolatedProjectConfig(
      `projects:
  api:
    path: ${repoDir}
    defaultBranch: main
    branchNaming:
      regex: "^feature/[a-z]+$"
    symlinks:
      - .env
  other:
    path: /tmp/not-this-repo
    defaultBranch: release
`,
      repoDir,
      "feature/current-worktree",
    );

    const parsed = parseYaml(output) as {
      projects: Record<
        string,
        {
          path: string;
          defaultBranch: string;
          branchNaming?: { regex: string };
          symlinks?: string[];
        }
      >;
    };

    const apiProject = parsed.projects.api;
    const otherProject = parsed.projects.other;

    expect(apiProject).toBeDefined();
    expect(otherProject).toBeDefined();
    if (!apiProject || !otherProject) {
      throw new Error("expected parsed projects");
    }

    expect(apiProject.path).toBe(repoDir);
    expect(apiProject.defaultBranch).toBe("feature/current-worktree");
    expect(apiProject.branchNaming).toEqual({ regex: "^feature/[a-z]+$" });
    expect(apiProject.symlinks).toEqual([
      ".env",
      "spur.yaml",
      "spur.yml",
      "AGENTS.md",
      "CLAUDE.md",
      ".agents",
      ".claude",
    ]);

    expect(otherProject.path).toBe("/tmp/not-this-repo");
    expect(otherProject.defaultBranch).toBe("release");
  });

  it("strips listener fields from every project while preserving other config", () => {
    const repoDir = createRepo("spur-isolated-project-config-");
    cleanupPaths.push(repoDir);

    const output = buildIsolatedProjectConfig(
      `projects:
  api:
    path: ${repoDir}
    defaultBranch: main
    symlinks:
      - .env
    sources:
      - github
    triggers:
      - gh-pr-review-spawn
    mcp:
      servers:
        - local
    env:
      FOO: bar
    spawn:
      steps: [a, b]
  other:
    path: /tmp/not-this-repo
    defaultBranch: release
    sources:
      - github
    triggers:
      - gh-pr-review-spawn
    env:
      BAZ: qux
    spawn:
      steps: [a, b]
`,
      repoDir,
      "feature/current-worktree",
    );

    const parsed = parseYaml(output) as {
      projects: Record<string, Record<string, unknown>>;
    };

    const apiProject = parsed.projects.api;
    const otherProject = parsed.projects.other;
    if (!apiProject || !otherProject) {
      throw new Error("expected parsed projects");
    }

    // current-repo: listeners removed, overrides still applied, other fields kept
    expect(apiProject.sources).toBeUndefined();
    expect(apiProject.triggers).toBeUndefined();
    expect(apiProject.spawn).toBeUndefined();
    expect(apiProject.path).toBe(repoDir);
    expect(apiProject.defaultBranch).toBe("feature/current-worktree");
    expect(apiProject.symlinks).toEqual([
      ".env",
      "spur.yaml",
      "spur.yml",
      "AGENTS.md",
      "CLAUDE.md",
      ".agents",
      ".claude",
    ]);
    expect(apiProject.mcp).toEqual({ servers: ["local"] });
    expect(apiProject.env).toEqual({ FOO: "bar" });

    // non-current-repo: listeners removed, nothing else rewritten
    expect(otherProject.sources).toBeUndefined();
    expect(otherProject.triggers).toBeUndefined();
    expect(otherProject.spawn).toBeUndefined();
    expect(otherProject.path).toBe("/tmp/not-this-repo");
    expect(otherProject.defaultBranch).toBe("release");
    expect(otherProject.env).toEqual({ BAZ: "qux" });
    expect(otherProject.symlinks).toBeUndefined();
  });

  it("keeps non-step spawn fields when dropping default steps", () => {
    const repoDir = createRepo("spur-isolated-project-config-");
    cleanupPaths.push(repoDir);

    const output = buildIsolatedProjectConfig(
      `projects:
  api:
    path: ${repoDir}
    spawn:
      steps: [a]
      keepMe: x
  other:
    path: /tmp/not-this-repo
    spawn:
      steps: [a]
      keepMe: x
`,
      repoDir,
      undefined,
      { project: "api" },
    );

    const parsed = parseYaml(output) as {
      projects: Record<string, Record<string, unknown>>;
    };
    expect(parsed.projects["api"]?.["spawn"]).toEqual({ keepMe: "x" });
    expect(parsed.projects["other"]?.["spawn"]).toEqual({ keepMe: "x" });
  });

  it("produces a config the parser reads without default spawn steps", () => {
    const repoDir = createRepo("spur-isolated-project-config-");
    cleanupPaths.push(repoDir);

    const output = buildIsolatedProjectConfig(
      `projects:\n  api:\n    path: ${repoDir}\n    spawn:\n      steps: [a, b]\n`,
      repoDir,
    );

    const config = parseConfigText(join(repoDir, "project.yaml"), output);
    expect(config.projects["api"]?.spawn?.steps).toBeUndefined();
  });

  it("leaves the connected config file untouched", () => {
    const repoDir = createRepo("spur-isolated-project-config-");
    cleanupPaths.push(repoDir);
    const inputPath = join(repoDir, "spur.yaml");
    const outputPath = join(repoDir, "project.yaml");
    const source = `projects:\n  api:\n    path: ${repoDir}\n    spawn:\n      steps: [a, b]\n`;
    writeFileSync(inputPath, source, "utf8");

    writeIsolatedProjectConfig({ inputPath, outputPath, currentWorktreePath: repoDir });

    expect(readFileSync(inputPath, "utf8")).toBe(source);
    expect(readFileSync(outputPath, "utf8")).not.toContain("steps");
  });

  it("leaves projects without listener fields unaffected", () => {
    const repoDir = createRepo("spur-isolated-project-config-");
    cleanupPaths.push(repoDir);

    const output = buildIsolatedProjectConfig(
      `projects:
  other:
    path: /tmp/not-this-repo
    defaultBranch: release
`,
      repoDir,
      "feature/current-worktree",
    );

    const parsed = parseYaml(output) as {
      projects: Record<string, Record<string, unknown>>;
    };

    const otherProject = parsed.projects.other;
    if (!otherProject) {
      throw new Error("expected parsed project");
    }

    expect(otherProject.path).toBe("/tmp/not-this-repo");
    expect(otherProject.defaultBranch).toBe("release");
    expect(otherProject.sources).toBeUndefined();
    expect(otherProject.triggers).toBeUndefined();
  });
});
