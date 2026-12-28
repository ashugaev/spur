import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  readInterfaceConsent,
  readSession,
  sessionFilePath,
  writeSession,
} from "../../src/metadata.js";
import { SessionService } from "../../src/session-service.js";
import { TaskStatusError } from "../../src/task-status.js";
import type { SessionRecord } from "../../src/types.js";
import { readCurrentBranch } from "../../src/workspace.js";
import { createTempDir, execFileAsync } from "../helpers/common.js";

it("branch binding baseline: Git rename leaves persisted metadata stale and strict consent rejects", async () => {
  const dir = await createTempDir("spur-branch-binding-");
  let service: SessionService | undefined;
  try {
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
    await execFileAsync(
      "git",
      ["remote", "add", "origin", "https://github.com/fixture-owner/fixture-repo.git"],
      { cwd: repo },
    );
    const dataDir = join(dir, "data");
    const configPath = join(dir, "spur.yaml");
    writeFileSync(
      configPath,
      JSON.stringify({
        server: { host: "127.0.0.1", port: 44557 },
        dataDir,
        worktreeDir: join(dir, "worktrees"),
        projects: { fixture: { path: repo, defaultBranch: "main", sources: {} } },
      }),
    );
    const policyPath = join(dir, "review-policy.json");
    writeFileSync(policyPath, JSON.stringify({ repositories: ["fixture-owner/fixture-repo"] }));
    vi.stubEnv("SPUR_REVIEW_APP_CONFIG", policyPath);
    service = new SessionService(configPath, undefined, { deferBackgroundLoops: true });
    const record: SessionRecord = {
      id: "fixture-branch",
      project: "fixture",
      agent: "codex",
      agentLaunchId: "fixture-launch",
      prompt: "Reproduce branch metadata drift",
      branch: "feature/before",
      worktree: false,
      worktreePath: repo,
      tmuxSession: "fixture-branch",
      launchCommand: "codex",
      status: "running",
      taskStatusRevision: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeSession(dataDir, record);
    const recordPath = sessionFilePath(dataDir, record.project, record.id);
    const original = readFileSync(recordPath);
    expect(await readCurrentBranch(repo)).toBe("feature/before");
    expect(readSession(dataDir, record.id)?.branch).toBe("feature/before");
    await execFileAsync("git", ["branch", "-m", "feature/after"], { cwd: repo });
    expect(await readCurrentBranch(repo)).toBe("feature/after");
    expect(readSession(dataDir, record.id)?.branch).toBe("feature/before");
    expect(readFileSync(recordPath)).toEqual(original);
    const declaration = service.writeTaskStatus(record.id, {
      state: "needs_input",
      revision: 0,
      agentLaunchId: "fixture-launch",
      questions: [{ question: "Approve the fixture flag?", options: [], images: [] }],
      interfaceManifest: {
        version: 1,
        repository: "fixture-owner/fixture-repo",
        baseBranch: "main",
        surfaces: [
          {
            kind: "CLI",
            id: "fixture",
            before: ["fixture"],
            after: ["fixture --preview"],
            constraints: ["Fixture only"],
          },
        ],
      },
    });
    await expect(declaration).rejects.toBeInstanceOf(TaskStatusError);
    await expect(declaration).rejects.toMatchObject({
      statusCode: 400,
      code: "invalid_task_status",
      message: "Interface approval repository/branch mismatch",
    });
    expect(readSession(dataDir, record.id)?.branch).toBe("feature/before");
    expect(readFileSync(recordPath)).toEqual(original);
    expect(readInterfaceConsent(dataDir, record.id)).toBeNull();
  } finally {
    service?.dispose();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(existsSync(dir)).toBe(false);
});
