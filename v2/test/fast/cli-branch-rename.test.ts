import { writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type * as Client from "../../src/client.js";
import { afterEach, expect, it, vi } from "vitest";
import { createTempDir, execFileAsync } from "../helpers/common.js";
import { readCurrentBranch } from "../../src/workspace.js";
import { postJson } from "../../src/client.js";
import { createProgram } from "../../src/cli.js";

vi.mock("../../src/client.js", async (original) => ({
  ...(await original<typeof Client>()),
  postJson: vi.fn(async () => ({})),
}));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(postJson).mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await createTempDir("spur-branch-cli-");
  dirs.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  await execFileAsync("git", ["init", "-b", "feature/before"], { cwd: repo });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    ],
    { cwd: repo },
  );
  const config = join(dir, "spur.yaml");
  writeFileSync(
    config,
    JSON.stringify({
      dataDir: join(dir, "data"),
      worktreeDir: join(dir, "worktrees"),
      server: { host: "127.0.0.1", port: 44557 },
      projects: { fixture: { path: repo, branchNaming: { regex: "^feature/[a-z]+$" } } },
    }),
  );
  const run = async (...args: string[]) => {
    const previous = process.cwd();
    process.chdir(repo);
    try {
      return await createProgram("/tmp/dist/cli.js").parseAsync([
        "node",
        "spur",
        "--config",
        config,
        "branch",
        "rename",
        "--project",
        "fixture",
        ...args,
      ]);
    } finally {
      process.chdir(previous);
    }
  };
  return { repo, config, run };
}

it("branch binding: session dispatch uses explicit session or SPUR_SESSION and never falls back", async () => {
  const f = await fixture();
  vi.stubEnv("SPUR_SESSION", "environment");
  await f.run("feature/after", "--session", "explicit");
  expect(postJson).toHaveBeenLastCalledWith(
    "/tmp/dist/cli.js",
    "/sessions/explicit/branch/rename",
    { name: "feature/after", project: "fixture", cwdRoot: f.repo },
    f.config,
  );
  await f.run("feature/after", "--session", " explicit ");
  expect(postJson).toHaveBeenLastCalledWith(
    "/tmp/dist/cli.js",
    "/sessions/explicit/branch/rename",
    { name: "feature/after", project: "fixture", cwdRoot: f.repo },
    f.config,
  );
  await f.run("feature/after");
  expect(postJson).toHaveBeenLastCalledWith(
    "/tmp/dist/cli.js",
    "/sessions/environment/branch/rename",
    { name: "feature/after", project: "fixture", cwdRoot: f.repo },
    f.config,
  );
  vi.mocked(postJson).mockRejectedValueOnce(new Error("daemon refused"));
  await expect(f.run("feature/after")).rejects.toThrow("daemon refused");
  expect(await readCurrentBranch(f.repo)).toBe("feature/before");
  await expect(f.run("invalid")).rejects.toThrow("must match");
});

it("branch binding: sessionless rename remains Git only", async () => {
  const f = await fixture();
  vi.stubEnv("SPUR_SESSION", "");
  await f.run("feature/after");
  expect(await readCurrentBranch(f.repo)).toBe("feature/after");
  expect(postJson).not.toHaveBeenCalled();
});

it.each([false, true])(
  "branch binding: whitespace-only ambient session refuses before dispatch or Git, explicit=%s",
  async (explicit) => {
    const f = await fixture();
    vi.stubEnv("SPUR_SESSION", "  ");
    await expect(
      f.run("feature/after", ...(explicit ? ["--session", "explicit"] : [])),
    ).rejects.toThrow("branch rename SPUR_SESSION must not be whitespace-only");
    expect(postJson).not.toHaveBeenCalled();
    expect(await readCurrentBranch(f.repo)).toBe("feature/before");
  },
);

it.each([
  { label: "empty with no ambient session", session: "", ambient: undefined },
  { label: "whitespace with no ambient session", session: "  ", ambient: undefined },
  { label: "empty with ambient session", session: "", ambient: "environment" },
  { label: "whitespace with ambient session", session: "  ", ambient: "environment" },
])(
  "branch binding: explicit $label refuses before dispatch or Git",
  async ({ session, ambient }) => {
    const f = await fixture();
    vi.stubEnv("SPUR_SESSION", ambient);
    await expect(f.run("feature/after", "--session", session)).rejects.toThrow(
      "branch rename --session must be non-empty",
    );
    expect(postJson).not.toHaveBeenCalled();
    expect(await readCurrentBranch(f.repo)).toBe("feature/before");
  },
);
