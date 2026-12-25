import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as ReviewInterfaceConsent from "../../src/review-interface-consent.js";
import { afterEach, expect, it, vi } from "vitest";
import * as metadata from "../../src/metadata.js";
import { SessionService } from "../../src/session-service.js";
import type { SessionRecord, SessionView } from "../../src/types.js";
import { readPrAlertOwnership, writeWorkspaceState } from "../../src/workspace-store.js";
import * as workspace from "../../src/workspace.js";
import { createTempDir, execFileAsync } from "../helpers/common.js";

vi.mock("../../src/review-interface-consent.js", async (original) => ({
  ...(await original<typeof ReviewInterfaceConsent>()),
  reconcileInterfaceConsent: vi.fn(async () => undefined),
}));

const fixtures: { dir: string; service: SessionService }[] = [];
afterEach(() => {
  for (const { dir, service } of fixtures.splice(0)) {
    service.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function internals(service: SessionService) {
  return service as unknown as {
    enrich(record: SessionRecord): Promise<SessionView>;
    refreshDashboardCacheEntry(record: SessionRecord): Promise<void>;
    persistSpawnPlaceholder(
      record: SessionRecord,
      alerts: boolean,
      reuse: { workspaceId: string },
      take: boolean,
      written: () => void,
      prepare?: () => void,
    ): Promise<void>;
  };
}

async function fixture() {
  const dir = await createTempDir("spur-rename-service-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo });
  await git("init", "-b", "feature/before");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  await git("remote", "add", "origin", "https://github.com/fixture-owner/fixture-repo.git");
  const dataDir = join(dir, "data");
  const configPath = join(dir, "spur.yaml");
  writeFileSync(
    configPath,
    JSON.stringify({
      server: { host: "127.0.0.1", port: 44557 },
      dataDir,
      worktreeDir: join(dir, "worktrees"),
      projects: {
        fixture: {
          path: repo,
          defaultBranch: "main",
          branchNaming: { regex: "^feature/[a-z]+$" },
          sources: {},
        },
      },
    }),
  );
  const policyPath = join(dir, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ repositories: ["fixture-owner/fixture-repo"] }));
  vi.stubEnv("SPUR_REVIEW_APP_CONFIG", policyPath);
  const service = new SessionService(configPath, undefined, { deferBackgroundLoops: true });
  fixtures.push({ dir, service });
  vi.spyOn(internals(service), "enrich").mockImplementation(async (record) => ({
    id: record.id,
    project: record.project,
    agent: record.agent,
    prompt: record.prompt,
    branch: record.branch,
    worktree: record.worktree,
    worktreePath: record.worktreePath,
    tmuxSession: record.tmuxSession,
    launchCommand: record.launchCommand,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lifecycle: { instanceId: "fixture", revision: 0, operation: null },
    state: "waiting",
    runtimeAlive: true,
    workspaceExists: true,
    lastActivityAt: record.updatedAt,
    artifacts: [],
    services: [],
    sidecars: [],
  }));
  vi.spyOn(internals(service), "refreshDashboardCacheEntry").mockResolvedValue();
  const record: SessionRecord = {
    id: "fixture-owner",
    project: "fixture",
    agent: "codex",
    agentSessionId: "fixture-native-session",
    agentLaunchId: "fixture-launch",
    prompt: "fixture",
    branch: "feature/before",
    worktree: false,
    worktreePath: repo,
    tmuxSession: "fixture-owner",
    launchCommand: "codex",
    status: "running",
    taskStatusRevision: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  metadata.writeSession(dataDir, record);
  const read = (id = record.id) => metadata.readSession(dataDir, id);
  const bytes = (id = record.id) => readFileSync(metadata.sessionFilePath(dataDir, "fixture", id));
  const rename = (name: string, overrides: Partial<{ project: string; cwdRoot: string }> = {}) =>
    service.renameBranch(record.id, { name, project: "fixture", cwdRoot: repo, ...overrides });
  const sibling = (overrides: Partial<SessionRecord> = {}) => {
    const member = { ...record, id: "fixture-sibling", workspaceId: record.id, ...overrides };
    metadata.writeSession(dataDir, member);
    return member;
  };
  const propose = () =>
    service.writeTaskStatus(record.id, {
      state: "needs_input",
      revision: 0,
      agentLaunchId: "fixture-launch",
      questions: [{ question: "Approve fixture?", options: [], images: [] }],
      interfaceManifest: {
        version: 1,
        repository: "fixture-owner/fixture-repo",
        baseBranch: "main",
        surfaces: [
          {
            kind: "CLI",
            id: "fixture",
            before: ["old"],
            after: ["new"],
            constraints: ["Fixture only"],
          },
        ],
      },
    });
  return { dir, repo, git, dataDir, service, record, read, bytes, rename, sibling, propose };
}

it("branch binding: rename aligns workspace members and unrelated records stay unchanged", async () => {
  const f = await fixture();
  const member = f.sibling({ status: "killed" });
  metadata.writeSession(f.dataDir, { ...f.record, id: "unrelated", workspaceId: "unrelated" });
  const unrelated = f.bytes("unrelated");
  metadata.writeSession(f.dataDir, {
    ...f.record,
    id: "foreign",
    project: "other",
    workspaceId: f.record.id,
  });
  const foreignPath = metadata.sessionFilePath(f.dataDir, "other", "foreign");
  const foreign = readFileSync(foreignPath);
  await f.rename("feature/after");
  expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/after");
  expect(f.read()?.branch).toBe("feature/after");
  expect(f.read(member.id)).toMatchObject({ ...member, branch: "feature/after" });
  expect(f.bytes("unrelated")).toEqual(unrelated);
  expect(readFileSync(foreignPath)).toEqual(foreign);
});

it("branch binding: aligned same-name request is an idempotent no-op", async () => {
  const f = await fixture();
  const before = f.bytes();
  const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
  await f.rename("feature/before");
  expect(renameGit).not.toHaveBeenCalled();
  expect(f.bytes()).toEqual(before);
});

it.each(["rename", "checkout"])(
  "branch binding: explicit repair after plain Git %s",
  async (operation) => {
    const f = await fixture();
    f.sibling();
    await f.git(
      ...(operation === "rename"
        ? ["branch", "-m", "feature/after"]
        : ["switch", "-c", "feature/after"]),
    );
    const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
    await f.rename("feature/after");
    expect(f.read()?.branch).toBe("feature/after");
    expect(f.read("fixture-sibling")?.branch).toBe("feature/after");
    expect(renameGit).not.toHaveBeenCalled();
  },
);

it("branch binding: stale to third branch refuses", async () => {
  const f = await fixture();
  await f.git("branch", "-m", "feature/after");
  const before = f.bytes();
  await expect(f.rename("feature/third")).rejects.toMatchObject({ statusCode: 409 });
  expect(f.bytes()).toEqual(before);
  expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/after");
});

it("branch binding: rejects project cwd repository and detached HEAD", async () => {
  const f = await fixture();
  const before = f.bytes();
  await expect(f.rename("feature/after", { project: "other" })).rejects.toMatchObject({
    statusCode: 400,
  });
  await expect(f.rename("invalid")).rejects.toMatchObject({ statusCode: 400 });
  await expect(f.rename("feature/after", { cwdRoot: f.dir })).rejects.toMatchObject({
    statusCode: 409,
  });
  const foreign = join(f.dir, "foreign");
  mkdirSync(foreign);
  await execFileAsync("git", ["init"], { cwd: foreign });
  metadata.writeSession(f.dataDir, { ...f.record, worktreePath: foreign });
  await expect(f.rename("feature/after", { cwdRoot: foreign })).rejects.toMatchObject({
    statusCode: 409,
  });
  metadata.writeSession(f.dataDir, f.record);
  await f.git("checkout", "--detach");
  await expect(f.rename("feature/after")).rejects.toMatchObject({ statusCode: 409 });
  expect(f.bytes()).toEqual(before);
});

it.each(["branch", "path", "lifecycle"])(
  "branch binding: rejects conflicting workspace %s",
  async (conflict) => {
    const f = await fixture();
    f.sibling(
      conflict === "branch"
        ? { branch: "feature/third" }
        : conflict === "path"
          ? { worktreePath: f.dir }
          : { status: "spawning" },
    );
    const before = f.bytes();
    await expect(f.rename("feature/after")).rejects.toMatchObject({ statusCode: 409 });
    expect(f.bytes()).toEqual(before);
    expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/before");
  },
);

it("branch binding: membership changes fail closed", async () => {
  const f = await fixture();
  const rename = workspace.renameWorkspaceBranch;
  vi.spyOn(workspace, "renameWorkspaceBranch").mockImplementation(async (...args) => {
    await rename(...args);
    f.sibling();
  });
  await expect(f.rename("feature/after")).rejects.toMatchObject({ statusCode: 409 });
  expect(f.read()?.branch).toBe("feature/before");
  await f.rename("feature/after");
  expect(f.read()?.branch).toBe("feature/after");
});

it("branch binding: Git refusal preserves metadata", async () => {
  const f = await fixture();
  await f.git("branch", "feature/after");
  const before = f.bytes();
  await expect(f.rename("feature/after")).rejects.toMatchObject({ statusCode: 409 });
  expect(f.bytes()).toEqual(before);
  expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/before");
});

it("branch binding: concurrent checkout fails closed and fresh record fields survive Git awaits", async () => {
  const f = await fixture();
  const rename = workspace.renameWorkspaceBranch;
  const mutate = vi
    .spyOn(workspace, "renameWorkspaceBranch")
    .mockImplementation(async (...args) => {
      await rename(...args);
      const record = f.read();
      if (!record) throw new Error("Missing fixture");
      metadata.writeSession(f.dataDir, { ...record, prompt: "Updated during Git" });
    });
  await f.rename("feature/after");
  expect(f.read()?.prompt).toBe("Updated during Git");
  mutate.mockImplementation(async (...args) => {
    await rename(...args);
    await f.git("switch", "-c", "feature/third");
  });
  await expect(f.rename("feature/final")).rejects.toMatchObject({ statusCode: 409 });
  expect(f.read()?.branch).toBe("feature/after");
  expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/third");
});

it("branch binding: requester last permits partial-write recovery", async () => {
  const f = await fixture();
  f.sibling();
  const write = metadata.writeSession;
  const writes = vi.spyOn(metadata, "writeSession").mockImplementation((dir, record) => {
    if (record.id === f.record.id) throw new Error("fixture storage failure");
    write(dir, record);
  });
  await expect(f.rename("feature/after")).rejects.toThrow("fixture storage failure");
  expect(f.read()?.branch).toBe("feature/before");
  expect(f.read("fixture-sibling")?.branch).toBe("feature/after");
  writes.mockRestore();
  await f.rename("feature/after");
  expect(f.read()?.branch).toBe("feature/after");
});

it("branch binding: same-name adoption unlocks the first consent request", async () => {
  const f = await fixture();
  const sibling = f.sibling();
  const before = f.bytes();
  const siblingBefore = f.bytes(sibling.id);
  const identity = {
    id: f.record.id,
    agentSessionId: f.record.agentSessionId,
    agentLaunchId: f.record.agentLaunchId,
    taskStatusRevision: f.record.taskStatusRevision,
  };
  await f.git("switch", "-c", "feature/after");
  const head = (await f.git("rev-parse", "HEAD")).stdout.trim();
  const tip = (await f.git("symbolic-ref", "--short", "HEAD")).stdout.trim();
  await expect(f.propose()).rejects.toMatchObject({
    statusCode: 400,
    code: "invalid_task_status",
    message: "Interface approval repository/branch mismatch",
  });
  expect(f.bytes()).toEqual(before);
  expect(f.bytes(sibling.id)).toEqual(siblingBefore);
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)).toBeNull();
  const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
  await f.rename("feature/after");
  expect(renameGit).not.toHaveBeenCalled();
  expect(f.read()).toMatchObject({ ...identity, branch: "feature/after" });
  expect(f.read(sibling.id)).toMatchObject({ ...sibling, branch: "feature/after" });
  expect((await f.git("rev-parse", "HEAD")).stdout.trim()).toBe(head);
  expect((await f.git("symbolic-ref", "--short", "HEAD")).stdout.trim()).toBe(tip);
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)).toBeNull();
  await f.propose();
  const fresh = metadata.readInterfaceConsent(f.dataDir, f.record.id);
  expect(fresh).toMatchObject({
    session: f.record.id,
    branch: "feature/after",
    generation: 1,
    repository: "fixture-owner/fixture-repo",
  });
  expect(fresh?.challenge).toEqual(expect.any(String));
  expect(f.read()).toMatchObject({
    ...identity,
    branch: "feature/after",
    taskStatus: { consentChallenge: fresh?.challenge },
  });
});

it("branch binding: A to B to A never revives old consent and fresh proposal binds repaired branch", async () => {
  const f = await fixture();
  const send = vi.spyOn(f.service, "send").mockResolvedValue({} as SessionView);
  const pr = {
    repo: "fixture-owner/fixture-repo",
    number: 1,
    url: "https://github.com/fixture-owner/fixture-repo/pull/1",
  };
  metadata.writeSession(f.dataDir, { ...f.record, pr });
  await f.propose();
  const first = metadata.readInterfaceConsent(f.dataDir, f.record.id);
  if (!first) throw new Error("Missing fixture consent");
  const taskStatus = f.read()?.taskStatus;
  if (!taskStatus) throw new Error("Missing fixture task status");
  f.sibling({ taskStatus });
  const consentPath = join(f.dataDir, "interface-consent", `${f.record.id}.json`);
  const consentBytes = readFileSync(consentPath);
  await f.rename("feature/after");
  expect(f.read()?.taskStatus).toBeUndefined();
  expect(f.read("fixture-sibling")?.taskStatus).toBeUndefined();
  expect(readFileSync(consentPath)).toEqual(consentBytes);
  await f.git("branch", "-m", "feature/before");
  await f.rename("feature/before");
  expect(f.read()?.pr).toEqual(pr);
  await expect(
    f.service.answerRequest(f.record.id, {
      kind: "consent_decision",
      challenge: first.challenge,
      decision: "approved",
    }),
  ).rejects.toMatchObject({ reason: "superseded" });
  expect(send).not.toHaveBeenCalled();
  expect(readFileSync(consentPath)).toEqual(consentBytes);
  await f.propose();
  const fresh = metadata.readInterfaceConsent(f.dataDir, f.record.id);
  if (!fresh) throw new Error("Missing fresh fixture consent");
  expect(fresh.generation).toBe(first.generation + 1);
  expect(fresh.challenge).not.toBe(first.challenge);
  await f.service.answerRequest(f.record.id, {
    kind: "consent_decision",
    challenge: fresh.challenge,
    decision: "approved",
  });
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)?.decision).toBe("approved");
  expect(send).toHaveBeenCalledOnce();
});

it("branch binding: fresh proposal binds repaired branch and foreign repository remains rejected", async () => {
  const f = await fixture();
  await f.propose();
  const first = metadata.readInterfaceConsent(f.dataDir, f.record.id);
  await f.git("branch", "-m", "feature/after");
  await f.rename("feature/after");
  await f.propose();
  const fresh = metadata.readInterfaceConsent(f.dataDir, f.record.id);
  expect(fresh).toMatchObject({
    branch: "feature/after",
    generation: (first?.generation ?? 0) + 1,
  });
  expect(fresh?.challenge).not.toBe(first?.challenge);
  await f.git("remote", "set-url", "origin", "https://github.com/foreign/repository.git");
  await expect(f.propose()).rejects.toMatchObject({
    message: "Interface approval repository/branch mismatch",
  });
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)).toEqual(fresh);
});

it("branch binding: active pending redeclaration keeps its challenge", async () => {
  const f = await fixture();
  await f.propose();
  const first = metadata.readInterfaceConsent(f.dataDir, f.record.id);
  await f.propose();
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)?.challenge).toBe(first?.challenge);
});

it("branch binding: rename preserves unrelated task questions", async () => {
  const f = await fixture();
  await f.service.writeTaskStatus(f.record.id, {
    state: "needs_input",
    revision: 0,
    agentLaunchId: "fixture-launch",
    questions: [{ question: "Continue?", options: [], images: [] }],
  });
  const question = f.read()?.taskStatus;
  await f.rename("feature/after");
  expect(f.read()?.taskStatus).toEqual(question);
});

it("branch binding: reuse preflight cannot insert stale binding", async () => {
  const f = await fixture();
  const child = { ...f.record, id: "fixture-child", workspaceId: f.record.id };
  await f.rename("feature/after");
  await expect(
    internals(f.service).persistSpawnPlaceholder(
      child,
      false,
      { workspaceId: f.record.id },
      false,
      () => {},
    ),
  ).rejects.toThrow("workspace binding changed");
  expect(f.read(child.id)).toBeNull();
});

it("branch binding: stale reuse leaves PR alert ownership and placeholder unchanged", async () => {
  const f = await fixture();
  const child = { ...f.record, id: "fixture-child", workspaceId: f.record.id };
  await f.rename("feature/after");
  writeWorkspaceState(f.dataDir, f.record.id, { slots: { title: "Keep", links: [] } });
  const workspaceFile = join(f.dataDir, "workspaces", `${f.record.id}.json`);
  const workspaceBefore = readFileSync(workspaceFile);
  const anchorBefore = f.bytes();
  const prepare = vi.fn();
  const written = vi.fn();

  await expect(
    internals(f.service).persistSpawnPlaceholder(
      child,
      true,
      { workspaceId: f.record.id },
      false,
      written,
      prepare,
    ),
  ).rejects.toThrow("workspace binding changed");

  expect(readPrAlertOwnership(f.dataDir, f.record.id)).toEqual({ state: "unclaimed" });
  expect(readFileSync(workspaceFile)).toEqual(workspaceBefore);
  expect(f.bytes()).toEqual(anchorBefore);
  expect(f.read(child.id)).toBeNull();
  expect(prepare).not.toHaveBeenCalled();
  expect(written).not.toHaveBeenCalled();
});
