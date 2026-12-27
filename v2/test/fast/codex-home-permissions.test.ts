import { execFile } from "node:child_process";
import type * as FsPromises from "node:fs/promises";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import type * as Os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCodexPlan,
  buildCodexRestorePlan,
  codexHookHomePath,
  ensureCodexHooksConfig,
} from "../../src/agents/codex.js";
import { setupAgentHooks } from "../../src/agents/index.js";

const { syntheticHome } = vi.hoisted(() => ({ syntheticHome: { path: "" } }));
vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof Os>();
  const fs = await vi.importActual<typeof FsPromises>("node:fs/promises");
  const path = await import("node:path");
  syntheticHome.path = await fs.mkdtemp(path.join(os.tmpdir(), "spur-codex-fixture-"));
  return { ...os, homedir: () => syntheticHome.path };
});
vi.mock("node:fs/promises", { spy: true });

const run = promisify(execFile);

afterAll(() => rm(syntheticHome.path, { recursive: true, force: true }));

describe("managed Codex home permissions", () => {
  let root: string;
  let toolDir: string;
  let home: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "spur-codex-permissions-"));
    toolDir = join(root, "tools");
    home = codexHookHomePath(toolDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("launches with a private home and restores from retained synthetic history", async () => {
    const binary = join(root, "synthetic-codex");
    const fixture = `#!/usr/bin/env node
const { statSync } = require("node:fs");
const mode = statSync(process.env.CODEX_HOME).mode & 0o7777;
console.log(JSON.stringify({ mode, args: process.argv.slice(2) }));
`;
    await writeFile(binary, fixture, { mode: 0o700 });
    vi.stubEnv("SPUR_CODEX_BIN", binary);
    const worktree = join(root, "worktree");
    await mkdir(worktree);

    const setup = () =>
      setupAgentHooks({
        agent: "codex",
        worktreePath: worktree,
        sessionToolDir: toolDir,
        managedAuth: true,
      });
    expect(await setup()).toEqual({ codexHomePath: home });
    const launch = buildCodexPlan("launch", { codexHomePath: home });
    const childOptions = { cwd: worktree, env: { PATH: process.env.PATH } };
    const first = await run("/bin/sh", ["-c", launch.launchCommand], childOptions);
    expect(first.stdout).toContain('"mode":448');
    expect(first.stdout).toContain('"--enable","hooks"');

    const sessions = join(home, "sessions");
    await mkdir(sessions);
    const history = join(sessions, "rollout.jsonl");
    const content =
      JSON.stringify({
        type: "session_meta",
        payload: { id: "synthetic-thread", cwd: worktree },
      }) + "\n";
    await writeFile(history, content);
    await chmod(history, 0o664);
    await chmod(home, 0o775);

    expect(await setup()).toEqual({ codexHomePath: home });
    const restore = await buildCodexRestorePlan(worktree, "restore", { codexHomePath: home });
    if (!restore) throw new Error("Expected synthetic history to be restored");
    const resumed = await run("/bin/sh", ["-c", restore.launchCommand], childOptions);
    expect(resumed.stdout).toContain('"mode":448');
    expect(resumed.stdout).toContain('"resume"');
    expect(resumed.stdout).toContain('"synthetic-thread"');
    expect(await readFile(history, "utf8")).toBe(content);
    expect((await stat(history)).mode & 0o777).toBe(0o664);
    expect((await stat(home)).mode & 0o077).toBe(0);
  });

  it("rejects a symlink without changing the target", async () => {
    const target = join(root, "target");
    await mkdir(target);
    await chmod(target, 0o755);
    await mkdir(toolDir);
    await symlink(target, home);
    const config = join(target, "config.toml");
    await writeFile(config, "# sentinel");

    await expect(ensureCodexHooksConfig(toolDir, [], { managedAuth: true })).rejects.toThrow();
    expect((await lstat(home)).isSymbolicLink()).toBe(true);
    expect((await stat(target)).mode & 0o777).toBe(0o755);
    expect(await readFile(config, "utf8")).toBe("# sentinel");
  });

  it("rejects a file at the managed home path", async () => {
    await mkdir(toolDir);
    await writeFile(home, "sentinel");
    await expect(ensureCodexHooksConfig(toolDir, [], { managedAuth: true })).rejects.toThrow();
    expect(await readFile(home, "utf8")).toBe("sentinel");
  });

  it("rejects an unowned retained directory before chmod or setup writes", async () => {
    await mkdir(home, { recursive: true });
    await chmod(home, 0o755);
    vi.spyOn(process, "geteuid").mockReturnValue((await stat(home)).uid + 1);
    await expect(ensureCodexHooksConfig(toolDir, [], { managedAuth: true })).rejects.toThrow(
      /owner/,
    );
    expect((await stat(home)).mode & 0o777).toBe(0o755);
    await expect(stat(join(home, "config.toml"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["rejects chmod", "does not apply chmod"])(
    "fails closed when the filesystem %s",
    async (failure) => {
      await mkdir(home, { recursive: true });
      await chmod(home, 0o755);
      const realFs = await vi.importActual<typeof FsPromises>("node:fs/promises");
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const handle = await realFs.open(...args);
        vi.spyOn(handle, "chmod").mockImplementation(async () => {
          if (failure === "rejects chmod") throw new Error("chmod refused");
        });
        return handle;
      });
      await expect(ensureCodexHooksConfig(toolDir, [], { managedAuth: true })).rejects.toThrow(
        /chmod refused|0700/,
      );
      await expect(stat(join(home, "config.toml"))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
});
