import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type * as ReviewInterfaceConsent from "../../src/review-interface-consent.js";
import { afterEach, expect, it, vi } from "vitest";
import * as metadata from "../../src/metadata.js";
import type { RestoreOperationContext } from "../../src/session-lifecycle.js";
import { _sessionEnvBaseForTests, SessionService } from "../../src/session-service.js";
import type {
  ProjectConfig,
  SessionRecord,
  SessionView,
  SpawnSessionRequest,
} from "../../src/types.js";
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

function sessionView(record: SessionRecord): SessionView {
  return {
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
    state: "waiting",
    lifecycle: { instanceId: "fixture", revision: 0, operation: null },
    runtimeAlive: false,
    workspaceExists: true,
    lastActivityAt: record.updatedAt,
    artifacts: [],
    services: [],
    sidecars: [],
  };
}

type InPlaceResolution = Pick<SessionRecord, "branch" | "branchSource"> & {
  checkout: { cwd: string; root: string | null };
};

type FixturePreparedSpawn = {
  readonly placeholder: SessionRecord;
  readonly request: SpawnSessionRequest;
  readonly reuseWorkspacePath?: string;
};
type FixtureAdmissionWaiter = {
  projectId: string;
  reservation?: symbol;
  reject: (error: Error) => void;
};

function internals(service: SessionService) {
  return service as unknown as {
    enrich(record: SessionRecord): Promise<SessionView>;
    refreshDashboardCacheEntry(record: SessionRecord): Promise<void>;
    taskBinder: { ready(): Promise<void> };
    sessionLifecycleLocks: Map<string, Promise<void>>;
    withSessionLifecycleLock(
      id: string,
      task: () => Promise<unknown>,
      operation?: RestoreOperationContext,
    ): Promise<unknown>;
    persistSpawnPlaceholder(
      record: SessionRecord,
      alerts: boolean,
      reuse: { workspaceId: string } | null,
      take: boolean,
      written: () => void,
      requestTaskId: string | undefined,
      validate?: () => void,
      prepare?: () => void,
      inPlace?: {
        checkout: InPlaceResolution["checkout"];
        resolve: () => Promise<InPlaceResolution>;
      },
    ): Promise<void>;
    restoreLocked(id: string): Promise<SessionView>;
    prepareRecoveredSpawn(record: SessionRecord): Promise<FixturePreparedSpawn>;
    prepareBackgroundSpawn(
      request: SpawnSessionRequest,
      options: { validatedLaunchSelection: { model?: string } },
    ): Promise<FixturePreparedSpawn>;
    prepareSessionAuthorization(): Promise<unknown>;
    logUserInput(id: string): void;
    registerDurableSpawn(record: SessionRecord): void;
    recoverDurableSpawns(): Promise<void>;
    observeDurableRuntime(record: SessionRecord): Promise<{ state: string }>;
    startBackgroundSpawn(prepared: FixturePreparedSpawn): Promise<SessionView>;
    runBackgroundSpawnAttempt(prepared: FixturePreparedSpawn, attempt: number): Promise<unknown>;
    tryReserveSpawnAdmission(project: string): symbol | null;
    spawnAdmissionWaiters: Set<FixtureAdmissionWaiter>;
    admissionReservations: Map<symbol, string>;
    backgroundSpawnRuns: Set<Promise<void>>;
    getProject(id: string): ProjectConfig;
    warnIfHostDiskLow(): Promise<void>;
    drainSpawnAdmissions(): void;
    spawnOnce(
      request: SpawnSessionRequest,
      options: { validatedLaunchSelection: { model?: string } },
    ): Promise<SessionView>;
  };
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

function beforeDeadline<T>(promise: Promise<T>, stage: string, timeoutMs = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Fixture timed out: ${stage}`)), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function queuedInPlace(record: SessionRecord): SessionRecord {
  return {
    ...record,
    worktreePath: realpathSync(record.worktreePath),
    status: "spawning",
    branchSource: "shared_workspace",
    launchCommand: "",
    spawnReceipt: { version: 1, acceptedAt: record.createdAt },
    spawnIntent: {
      version: 1,
      phase: "queued",
      request: {
        project: record.project,
        agent: record.agent,
        prompt: record.prompt,
        planMode: false,
        restrictWrites: false,
        overrides: { worktree: false },
      },
      defaultBranch: "main",
      preflightBatchId: "fixture",
      launchSelection: {},
      startupAttachments: [],
      submission: { state: "pending" },
    },
  };
}

function watchCheckout(f: Awaited<ReturnType<typeof fixture>>) {
  const service = internals(f.service);
  const root = realpathSync(f.repo);
  const key = `\0checkout:${root}`;
  const blocked = gate();
  const lock = service.withSessionLifecycleLock;
  let predecessor: Promise<void> | undefined;
  vi.spyOn(service, "withSessionLifecycleLock").mockImplementation((id, task, operation) => {
    const current = service.sessionLifecycleLocks.get(id);
    const result = lock.call(service, id, task, operation);
    if (id === key && current) {
      predecessor = current;
      blocked.open();
    }
    return result;
  });
  return {
    blocked,
    owner: () => service.sessionLifecycleLocks.get(key),
    predecessor: () => predecessor,
    checkout: { cwd: root, root },
    resolve: async () => {
      const checkout = await workspace.readInPlaceCheckout(f.repo);
      if (checkout.root === null || checkout.branch === null)
        throw new Error("Missing fixture checkout branch");
      return { branch: checkout.branch, branchSource: "shared_workspace" as const, checkout };
    },
  };
}

async function fixture(nested = false, branchRegex = "^feature/[a-z]+$") {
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
  const projectPath = nested ? join(repo, "project") : repo;
  if (nested) mkdirSync(projectPath);
  writeFileSync(
    configPath,
    JSON.stringify({
      server: { host: "127.0.0.1", port: 44557 },
      dataDir,
      worktreeDir: join(dir, "worktrees"),
      projects: {
        fixture: {
          path: projectPath,
          defaultBranch: "main",
          branchNaming: { regex: branchRegex },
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
  await internals(service).taskBinder.ready();
  vi.spyOn(internals(service), "enrich").mockImplementation(async (record) => ({
    ...sessionView(record),
    state: "waiting",
    runtimeAlive: true,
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
    worktreePath: projectPath,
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
  const linked = join(f.dir, "unrelated");
  await f.git("worktree", "add", "--detach", linked);
  const member = f.sibling({ status: "killed" });
  metadata.writeSession(f.dataDir, {
    ...f.record,
    id: "unrelated",
    workspaceId: "unrelated",
    worktreePath: linked,
  });
  const unrelated = f.bytes("unrelated");
  metadata.writeSession(f.dataDir, {
    ...f.record,
    id: "foreign",
    project: "other",
    workspaceId: f.record.id,
    worktreePath: linked,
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

it.each(["running", "stopped", "completed", "killed"] as const)(
  "branch binding: a retained independent %s desk blocks Git rename only",
  async (status) => {
    const f = await fixture(true);
    const peer = {
      ...f.record,
      id: "independent",
      workspaceId: "independent",
      worktreePath: f.repo,
      status,
    };
    metadata.writeSession(f.dataDir, peer);
    const before = f.bytes(peer.id);
    const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
    await expect(f.rename("feature/after")).rejects.toMatchObject({
      statusCode: 409,
      message: "Another workspace reserves this checkout",
    });
    expect(renameGit).not.toHaveBeenCalled();
    await f.git("branch", "-m", "feature/after");
    await f.rename("feature/after");
    expect(renameGit).not.toHaveBeenCalled();
    expect(f.read()?.branch).toBe("feature/after");
    expect(f.bytes(peer.id)).toEqual(before);
  },
);

it.each(["running", "stopped", "completed"] as const)(
  "branch binding: a %s restricted task joiner on the same checkout blocks Git rename",
  async (status) => {
    const f = await fixture(true);
    const joiner = {
      ...f.record,
      id: "joiner",
      workspaceId: "joiner",
      worktreePath: f.repo,
      restrictWrites: true,
      closeoutOwner: false,
      taskId: "task-1",
      status,
    };
    metadata.writeSession(f.dataDir, joiner);
    const before = f.bytes(joiner.id);
    const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
    await expect(f.rename("feature/after")).rejects.toMatchObject({
      statusCode: 409,
      message: "Another workspace reserves this checkout",
    });
    expect(renameGit).not.toHaveBeenCalled();
    expect(f.bytes(joiner.id)).toEqual(before);
  },
);

it.each(["missing", "unreadable"] as const)(
  "branch binding: distinguishes a %s nested peer checkout",
  async (state) => {
    const f = await fixture();
    const nested = join(f.repo, "peer-project");
    if (state === "unreadable") mkdirSync(nested);
    const peer = {
      ...f.record,
      id: "independent",
      workspaceId: "independent",
      worktreePath: nested,
    };
    metadata.writeSession(f.dataDir, peer);
    await f.propose();
    const ownerBefore = f.bytes();
    const peerBefore = f.bytes(peer.id);
    const consentFile = join(f.dataDir, "interface-consent", `${f.record.id}.json`);
    const consentBefore = readFileSync(consentFile);
    const readRoot = workspace.readGitWorkspaceRoot;
    vi.spyOn(workspace, "readGitWorkspaceRoot").mockImplementation(async (path) => {
      if (path === nested) throw Object.assign(new Error("fixture denial"), { code: "EACCES" });
      return readRoot(path);
    });
    const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
    if (state === "missing") {
      await f.rename("feature/after");
      expect(renameGit).toHaveBeenCalledOnce();
      expect(f.read()?.branch).toBe("feature/after");
    } else {
      await expect(f.rename("feature/after")).rejects.toMatchObject({
        statusCode: 409,
        message: "Cannot verify another workspace checkout",
      });
      expect(renameGit).not.toHaveBeenCalled();
      expect(f.bytes()).toEqual(ownerBefore);
    }
    expect(f.bytes(peer.id)).toEqual(peerBefore);
    expect(readFileSync(consentFile)).toEqual(consentBefore);
  },
);

it("branch binding: confirms non-Git before admitting fallback", async () => {
  const f = await fixture();
  const plain = join(f.dir, "plain");
  mkdirSync(plain);
  await expect(workspace.readInPlaceCheckout(plain)).resolves.toEqual({
    cwd: realpathSync(plain),
    root: null,
  });
  writeFileSync(join(plain, ".git"), "gitdir: missing-fixture-directory\n");
  await expect(workspace.readInPlaceCheckout(plain)).rejects.toBeInstanceOf(Error);
});

it("branch binding: explicit in-place spawn still requires the attached branch", async () => {
  const f = await fixture();
  const service = internals(f.service);
  vi.spyOn(service, "warnIfHostDiskLow").mockResolvedValue();
  const boundary = new Error("fixture stops before spawn reservation");
  const drain = vi.spyOn(service, "drainSpawnAdmissions").mockImplementation(() => {
    throw boundary;
  });
  const spawn = (branch: string) =>
    service.spawnOnce(
      {
        project: "fixture",
        agent: "codex",
        prompt: "fixture",
        branch,
        overrides: { worktree: false },
      },
      { validatedLaunchSelection: {} },
    );
  const before = f.bytes();
  await expect(spawn("feature/after")).rejects.toThrow(
    "shared workspace is on branch feature/before",
  );
  expect(drain).not.toHaveBeenCalled();
  await expect(spawn("feature/before")).rejects.toThrow(boundary.message);
  expect(drain).toHaveBeenCalledOnce();
  drain.mockClear();
  await f.git("symbolic-ref", "HEAD", "refs/heads/feature/unborn");
  await expect(spawn("feature/unborn")).rejects.toThrow(
    "branch override requires a git repository",
  );
  expect(drain).not.toHaveBeenCalled();
  const project = service.getProject("fixture");
  vi.spyOn(service, "getProject").mockReturnValue({ ...project, branchNaming: { regex: "^.+$" } });
  vi.spyOn(service, "prepareSessionAuthorization").mockResolvedValue(undefined);
  const prepared = await service.prepareBackgroundSpawn(
    { project: "fixture", agent: "codex", prompt: "fixture", overrides: { worktree: false } },
    { validatedLaunchSelection: {} },
  );
  expect(prepared.placeholder.branch).toBe(prepared.placeholder.id);
  expect(prepared.placeholder.branchSource).toBeUndefined();
  expect(prepared.placeholder.worktreePath).toBe(realpathSync(f.repo));
  await expect(service.prepareRecoveredSpawn(prepared.placeholder)).resolves.toMatchObject({
    placeholder: { branch: prepared.placeholder.id, worktreePath: realpathSync(f.repo) },
  });
  expect(f.bytes()).toEqual(before);
});

it("branch binding: in-place identity loss precedes prepare and durable writes", async () => {
  const f = await fixture();
  await f.propose();
  const before = f.bytes();
  const consentFile = join(f.dataDir, "interface-consent", `${f.record.id}.json`);
  const consentBefore = readFileSync(consentFile);
  const peer = { ...f.record, id: "independent", workspaceId: "independent" };
  const bothRoots = watchCheckout(f);
  const prepare = vi.fn();
  const written = vi.fn();
  const resolve = vi.fn().mockRejectedValue(new Error("in-place Git probe timed out"));
  await expect(
    internals(f.service).persistSpawnPlaceholder(
      peer,
      true,
      null,
      false,
      written,
      undefined,
      undefined,
      prepare,
      { checkout: bothRoots.checkout, resolve },
    ),
  ).rejects.toThrow("in-place Git probe timed out");
  expect(resolve).toHaveBeenCalledOnce();
  expect(prepare).not.toHaveBeenCalled();
  expect(written).not.toHaveBeenCalled();
  expect(f.read(peer.id)).toBeNull();
  expect(readPrAlertOwnership(f.dataDir, peer.id)).toEqual({ state: "unclaimed" });
  expect(f.bytes()).toEqual(before);
  expect(readFileSync(consentFile)).toEqual(consentBefore);
});

it("branch binding: queued recovery refuses a new configured checkout before activation", async () => {
  const f = await fixture();
  await f.propose();
  const consentFile = join(f.dataDir, "interface-consent", `${f.record.id}.json`);
  const consentBefore = readFileSync(consentFile);
  const queued = queuedInPlace(f.record);
  metadata.writeSession(f.dataDir, queued);
  const before = f.bytes();
  const service = internals(f.service);
  const launch = vi.spyOn(service, "startBackgroundSpawn").mockResolvedValue(sessionView(queued));
  service.registerDurableSpawn(queued);
  await service.recoverDurableSpawns();
  expect(launch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      placeholder: expect.objectContaining({
        worktreePath: queued.worktreePath,
        branch: queued.branch,
        spawnReceipt: queued.spawnReceipt,
        spawnIntent: queued.spawnIntent,
      }),
    }),
  );
  expect(f.bytes()).toEqual(before);
  launch.mockClear();
  const linked = join(f.dir, "new-checkout");
  const linkedBranch = "feature/after\u00a0";
  await f.git("worktree", "add", "-b", linkedBranch, linked);
  expect(await workspace.readAttachedBranchAtCommit(linked)).toBe(linkedBranch);
  const project = service.getProject("fixture");
  vi.spyOn(service, "getProject").mockReturnValue({ ...project, path: linked });
  await service.recoverDurableSpawns();
  expect(launch).not.toHaveBeenCalled();
  expect(f.read()).toMatchObject({
    error: "Accepted in-place spawn project directory changed or was not canonical",
  });
  const held = f.read();
  if (!held) throw new Error("Missing held fixture");
  const { error: _error, errorSource: _errorSource, ...reserved } = held;
  expect(reserved).toEqual(JSON.parse(before.toString()));
  expect(readFileSync(consentFile)).toEqual(consentBefore);
});

it("branch binding: refused queued activation retires only its granted waiter", async () => {
  const f = await fixture();
  const queued = queuedInPlace(f.record);
  metadata.writeSession(f.dataDir, queued);
  const service = internals(f.service);
  const prepared = await service.prepareRecoveredSpawn(queued);
  const linked = join(f.dir, "new-checkout");
  await f.git("worktree", "add", "-b", "feature/after", linked);
  const project = service.getProject("fixture");
  const configured = vi.spyOn(service, "getProject");
  const token = Symbol("fixture admission");
  const otherToken = Symbol("other admission");
  const otherWaiter = { projectId: "fixture", reservation: otherToken, reject: vi.fn() };
  service.spawnAdmissionWaiters.add(otherWaiter);
  service.admissionReservations.set(otherToken, "fixture");
  vi.spyOn(service, "tryReserveSpawnAdmission").mockImplementation(() => {
    configured.mockReturnValue({ ...project, path: linked });
    service.admissionReservations.set(token, "fixture");
    return token;
  });
  const launch = vi.spyOn(service, "runBackgroundSpawnAttempt").mockImplementation(() => {
    throw new Error("Fixture must not launch a background spawn");
  });
  try {
    void service.startBackgroundSpawn(prepared).catch(() => {});
    await beforeDeadline(Promise.all([...service.backgroundSpawnRuns]), "held queued activation");
    expect(launch).not.toHaveBeenCalled();
    expect([...service.spawnAdmissionWaiters]).toEqual([otherWaiter]);
    expect([...service.admissionReservations]).toEqual([[otherToken, "fixture"]]);
    expect(f.read()).toMatchObject({
      error: "Accepted in-place spawn project directory changed or was not canonical",
      worktreePath: queued.worktreePath,
      spawnIntent: queued.spawnIntent,
      spawnReceipt: queued.spawnReceipt,
    });
  } finally {
    service.spawnAdmissionWaiters.delete(otherWaiter);
    service.admissionReservations.delete(otherToken);
  }
});

it.each(["blank", "genuine"])(
  "branch binding: queued activation classifies a %s reuse ID consistently",
  async (kind) => {
    const f = await fixture();
    const service = internals(f.service);
    vi.spyOn(service, "prepareSessionAuthorization").mockResolvedValue(undefined);
    const isReuse = kind === "genuine";
    const prepared = await service.prepareBackgroundSpawn(
      {
        project: "fixture",
        agent: "codex",
        prompt: "fixture",
        overrides: { worktree: false },
        reuseWorkspaceSessionId: isReuse ? ` ${f.record.id}\t` : " \t\u00a0",
      },
      { validatedLaunchSelection: {} },
    );
    const persistedRequest = f.read(prepared.placeholder.id)?.spawnIntent?.request;
    expect(persistedRequest).toBeDefined();
    if (isReuse) {
      expect(persistedRequest?.reuseWorkspaceSessionId).toBe(f.record.id);
      expect(prepared.reuseWorkspacePath).toBe(realpathSync(f.repo));
    } else {
      expect(persistedRequest).not.toHaveProperty("reuseWorkspaceSessionId");
      expect(prepared.reuseWorkspacePath).toBeUndefined();
    }
    expect(prepared.request.reuseWorkspaceSessionId).toBe(isReuse ? f.record.id : undefined);
    const checkout = vi.spyOn(workspace, "readInPlaceCheckout").mockResolvedValue({
      cwd: realpathSync(f.repo),
      root: realpathSync(f.repo),
      branch: "feature/changed-while-queued",
    });
    const token = Symbol("fixture admission");
    vi.spyOn(service, "tryReserveSpawnAdmission").mockImplementation(() => {
      service.admissionReservations.set(token, "fixture");
      return token;
    });
    const launch = vi.spyOn(service, "runBackgroundSpawnAttempt").mockResolvedValue("completed");
    void service.startBackgroundSpawn(prepared).catch(() => {});
    await beforeDeadline(
      Promise.all([...service.backgroundSpawnRuns]),
      "queued reuse classification",
    );
    if (isReuse) {
      expect(checkout).not.toHaveBeenCalled();
      expect(launch).toHaveBeenCalledExactlyOnceWith(prepared, 1);
    } else {
      expect(checkout).toHaveBeenCalledExactlyOnceWith(f.repo);
      expect(launch).not.toHaveBeenCalled();
      expect(f.read(prepared.placeholder.id)?.error).toBe("Accepted in-place spawn branch changed");
    }
    expect(service.admissionReservations.has(token)).toBe(false);
  },
);

it.each(["queued", "workspace_ready", "launching"] as const)(
  "branch binding: restart revalidates legacy %s blank reuse before launch",
  async (phase) => {
    const f = await fixture();
    const service = internals(f.service);
    const queued = queuedInPlace(f.record);
    const intent = queued.spawnIntent;
    if (!intent) throw new Error("Missing fixture spawn intent");
    const legacy = {
      ...queued,
      spawnIntent: {
        ...intent,
        phase,
        request: { ...intent.request, reuseWorkspaceSessionId: " \t" },
      },
    };
    const recordPath = metadata.sessionFilePath(f.dataDir, legacy.project, legacy.id);
    writeFileSync(recordPath, JSON.stringify(legacy));
    expect(f.read()?.spawnIntent?.request).not.toHaveProperty("reuseWorkspaceSessionId");
    const observe = vi
      .spyOn(service, "observeDurableRuntime")
      .mockResolvedValue({ state: "absent" });
    const checkout = vi.spyOn(workspace, "readInPlaceCheckout").mockResolvedValue({
      cwd: realpathSync(f.repo),
      root: realpathSync(f.repo),
      branch: "feature/changed-before-restart",
    });
    const launch = vi.spyOn(service, "startBackgroundSpawn").mockImplementation(() => {
      throw new Error("Fixture must not launch a recovered spawn");
    });
    service.registerDurableSpawn(legacy);
    await beforeDeadline(service.recoverDurableSpawns(), "legacy reuse recovery");
    expect(observe).toHaveBeenCalledTimes(phase === "launching" ? 1 : 0);
    expect(checkout).toHaveBeenCalledExactlyOnceWith(f.repo);
    expect(launch).not.toHaveBeenCalled();
    expect(f.read()).toMatchObject({
      error: "Accepted in-place spawn branch changed",
      spawnIntent: { ...intent, phase },
      spawnReceipt: legacy.spawnReceipt,
    });
    expect(JSON.parse(f.bytes().toString()).spawnIntent.request).not.toHaveProperty(
      "reuseWorkspaceSessionId",
    );
  },
);

it.each(["foreground", "queued"])(
  "branch binding: %s placeholder keeps its admitted physical directory after symlink retarget",
  async (kind) => {
    const f = await fixture();
    const linked = join(f.dir, "retarget");
    await f.git("worktree", "add", "--detach", linked);
    const alias = join(f.dir, "configured");
    symlinkSync(f.repo, alias, "dir");
    const checkout = await workspace.readInPlaceCheckout(alias);
    if (checkout.root === null || checkout.branch === null)
      throw new Error("Missing fixture checkout branch");
    const branch = checkout.branch;
    writeFileSync(join(f.repo, "pnpm-lock.yaml"), "");
    writeFileSync(join(linked, "pnpm-workspace.yaml"), "");
    const record = { ...f.record, id: "fresh", workspaceId: "fresh", worktreePath: alias };
    const retarget = () => {
      unlinkSync(alias);
      symlinkSync(linked, alias, "dir");
    };
    const written = vi.fn();
    await internals(f.service).persistSpawnPlaceholder(
      record,
      false,
      null,
      false,
      () => {
        if (kind === "foreground") retarget();
        written(record.worktreePath);
      },
      undefined,
      undefined,
      kind === "queued" ? retarget : undefined,
      {
        checkout,
        resolve: async () => ({
          checkout,
          branch,
          branchSource: "shared_workspace",
        }),
      },
    );
    expect(realpathSync(alias)).toBe(realpathSync(linked));
    expect(written).toHaveBeenCalledExactlyOnceWith(realpathSync(f.repo));
    const admitted = f.read(record.id);
    expect(admitted?.worktreePath).toBe(realpathSync(f.repo));
    if (!admitted) throw new Error("Missing admitted fixture record");
    const envArgs = {
      agent: admitted.agent,
      projectId: admitted.project,
      sessionId: admitted.id,
      artifactsSessionId: admitted.id,
      dataDir: f.dataDir,
      repoPath: alias,
      symlinks: ["node_modules"],
    };
    const key = "npm_config_virtual_store_dir";
    const inPlaceArgs = { ...envArgs, repoPath: admitted.worktreePath };
    expect(_sessionEnvBaseForTests(inPlaceArgs)[key]).toBe(join(f.repo, "node_modules/.pnpm"));
    expect(_sessionEnvBaseForTests(envArgs)[key]).toBe(join(alias, "node_modules/.pnpm"));
    expect(_sessionEnvBaseForTests({ ...inPlaceArgs, symlinks: [] })).not.toHaveProperty(key);
    unlinkSync(join(f.repo, "pnpm-lock.yaml"));
    expect(_sessionEnvBaseForTests(inPlaceArgs)).not.toHaveProperty(key);
  },
);

it("branch binding: a queued post-write failure preserves the admitted directory", async () => {
  const f = await fixture();
  const linked = join(f.dir, "retarget");
  await f.git("worktree", "add", "--detach", linked);
  const alias = join(f.dir, "configured");
  symlinkSync(f.repo, alias, "dir");
  const service = internals(f.service);
  const project = service.getProject("fixture");
  vi.spyOn(service, "getProject").mockReturnValue({ ...project, path: alias });
  vi.spyOn(service, "prepareSessionAuthorization").mockResolvedValue(undefined);
  const failure = new Error("fixture post-write failure");
  let spawnedId: string | undefined;
  const logged = vi.spyOn(service, "logUserInput").mockImplementation((id) => {
    spawnedId = id;
    expect(f.read(id)?.worktreePath).toBe(realpathSync(f.repo));
    unlinkSync(alias);
    symlinkSync(linked, alias, "dir");
    throw failure;
  });
  await expect(
    service.prepareBackgroundSpawn(
      { project: "fixture", agent: "codex", prompt: "fixture", overrides: { worktree: false } },
      { validatedLaunchSelection: {} },
    ),
  ).rejects.toBe(failure);
  expect(logged).toHaveBeenCalledOnce();
  if (!spawnedId) throw new Error("Missing fixture spawn ID");
  expect(realpathSync(alias)).toBe(realpathSync(linked));
  expect(f.read(spawnedId)).toMatchObject({
    status: "errored",
    branch: "feature/before",
    worktreePath: realpathSync(f.repo),
  });
});

it.each(["foreground", "queued"])(
  "branch binding: in-place %s admission wins before the rename census",
  async (kind) => {
    const f = await fixture();
    const peer = { ...f.record, id: "independent", workspaceId: "independent" };
    const witness = watchCheckout(f);
    const entered = gate();
    const release = gate();
    const prepare = vi.fn();
    const admission = internals(f.service).persistSpawnPlaceholder(
      peer,
      false,
      null,
      false,
      () => {},
      undefined,
      undefined,
      kind === "queued" ? prepare : undefined,
      {
        checkout: witness.checkout,
        resolve: async () => {
          entered.open();
          await release.wait;
          return witness.resolve();
        },
      },
    );
    const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
    let rename: Promise<void> | undefined;
    try {
      await beforeDeadline(
        Promise.race([
          entered.wait,
          admission.then(() => {
            throw new Error("Admission returned before entering the fixture");
          }),
        ]),
        "admission-first entry",
        5_000,
      );
      const owner = witness.owner();
      expect(owner).toBeDefined();
      rename = expect(f.rename("feature/after")).rejects.toMatchObject({
        statusCode: 409,
        message: "Another workspace reserves this checkout",
      });
      await beforeDeadline(
        Promise.race([
          witness.blocked.wait,
          rename.then(() => {
            throw new Error("Rename settled without waiting on the checkout key");
          }),
        ]),
        "rename waiting for admission",
        5_000,
      );
      expect(witness.predecessor()).toBe(owner);
      expect(f.read(peer.id)).toBeNull();
      release.open();
      await beforeDeadline(Promise.all([admission, rename]), "admission-first result", 5_000);
    } finally {
      release.open();
      await beforeDeadline(Promise.allSettled([admission, rename]), "admission-first drain", 5_000);
    }
    expect(prepare).toHaveBeenCalledTimes(kind === "queued" ? 1 : 0);
    expect(renameGit).not.toHaveBeenCalled();
    expect(f.read(peer.id)?.branch).toBe("feature/before");
    expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/before");
  },
);

it.each(["foreground", "queued"])(
  "branch binding: in-place %s admission observes the branch after rename wins",
  async (kind) => {
    const f = await fixture();
    const peer = { ...f.record, id: "independent", workspaceId: "independent" };
    const witness = watchCheckout(f);
    const entered = gate();
    const release = gate();
    const service = internals(f.service);
    const renameGit = workspace.renameWorkspaceBranch;
    vi.spyOn(workspace, "renameWorkspaceBranch").mockImplementation(async (...args) => {
      entered.open();
      await release.wait;
      await renameGit(...args);
    });
    const rename = f.rename("feature/after");
    const prepare = vi.fn(() => expect(peer.branch).toBe("feature/after"));
    let admission: Promise<void> | undefined;
    try {
      await beforeDeadline(
        Promise.race([
          entered.wait,
          rename.then(() => {
            throw new Error("Rename returned before entering the fixture");
          }),
        ]),
        "rename-first entry",
        5_000,
      );
      const owner = witness.owner();
      expect(owner).toBeDefined();
      admission = service.persistSpawnPlaceholder(
        peer,
        false,
        null,
        false,
        () => {},
        undefined,
        undefined,
        kind === "queued" ? prepare : undefined,
        { checkout: witness.checkout, resolve: witness.resolve },
      );
      await beforeDeadline(
        Promise.race([
          witness.blocked.wait,
          admission.then(() => {
            throw new Error("Admission returned before acquiring the checkout lock");
          }),
        ]),
        "admission waiting for rename",
        5_000,
      );
      expect(witness.predecessor()).toBe(owner);
      expect(f.read(peer.id)).toBeNull();
      release.open();
      await beforeDeadline(Promise.all([rename, admission]), "rename-first result", 5_000);
    } finally {
      release.open();
      await beforeDeadline(Promise.allSettled([rename, admission]), "rename-first drain", 5_000);
    }
    expect(prepare).toHaveBeenCalledTimes(kind === "queued" ? 1 : 0);
    expect(f.read(peer.id)?.branch).toBe("feature/after");
  },
);

it.each(["restore", "rename"])(
  "branch binding: an existing independent checkout reservation protects %s-first ordering",
  async (first) => {
    const f = await fixture();
    const nested = join(f.repo, "peer");
    mkdirSync(nested);
    const peer = {
      ...f.record,
      id: "independent",
      workspaceId: "independent",
      worktreePath: nested,
      status: "stopped" as const,
    };
    metadata.writeSession(f.dataDir, peer);
    await f.propose();
    const anchorBefore = f.bytes();
    const peerBefore = f.bytes(peer.id);
    const consentFile = join(f.dataDir, "interface-consent", `${f.record.id}.json`);
    const consentBefore = readFileSync(consentFile);
    const headBefore = (await f.git("rev-parse", "HEAD")).stdout;
    const entered = gate();
    const release = gate();
    const readRoot = workspace.readGitWorkspaceRoot;
    vi.spyOn(workspace, "readGitWorkspaceRoot").mockImplementation(async (path) => {
      if (first === "rename" && path === nested) {
        entered.open();
        await release.wait;
      }
      return readRoot(path);
    });
    const restore = vi
      .spyOn(internals(f.service), "restoreLocked")
      .mockImplementation(async (id) => {
        expect(id).toBe(peer.id);
        if (first === "restore") {
          entered.open();
          await release.wait;
        }
        expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/before");
        return sessionView(peer);
      });
    const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
    const runRename = () =>
      expect(f.rename("feature/after")).rejects.toMatchObject({
        statusCode: 409,
        message: "Another workspace reserves this checkout",
      });
    const runRestore = () => f.service.restore(peer.id);
    const started = first === "restore" ? runRestore() : runRename();
    let second: Promise<unknown> | undefined;
    try {
      await beforeDeadline(
        Promise.race([
          entered.wait,
          started.then(() => {
            throw new Error("Operation returned before the fixture barrier");
          }),
        ]),
        "first restore/rename barrier",
      );
      second = first === "restore" ? runRename() : runRestore();
      await beforeDeadline(second, "second restore/rename operation");
    } finally {
      release.open();
      await beforeDeadline(Promise.allSettled([started, second]), "restore/rename drain");
    }
    await started;
    expect(restore).toHaveBeenCalledTimes(1);
    expect(renameGit).not.toHaveBeenCalled();
    expect((await f.git("symbolic-ref", "HEAD")).stdout.trim()).toBe("refs/heads/feature/before");
    expect((await f.git("rev-parse", "HEAD")).stdout).toBe(headBefore);
    expect(f.bytes()).toEqual(anchorBefore);
    expect(f.bytes(peer.id)).toEqual(peerBefore);
    expect(readFileSync(consentFile)).toEqual(consentBefore);
  },
);

it("branch binding: aligned same-name request is an idempotent no-op", async () => {
  const f = await fixture();
  const before = f.bytes();
  const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
  await f.rename("feature/before");
  expect(renameGit).not.toHaveBeenCalled();
  expect(f.bytes()).toEqual(before);
});

it("branch binding: same-name tags allow consent after adoption on the attached branch", async () => {
  const f = await fixture();
  const send = vi.spyOn(f.service, "send").mockResolvedValue(sessionView(f.record));
  await f.git("tag", "feature/before");
  await f.git("tag", "feature/after");
  const head = (await f.git("rev-parse", "HEAD")).stdout;
  await f.rename("feature/after");
  expect((await f.git("symbolic-ref", "HEAD")).stdout.trim()).toBe("refs/heads/feature/after");
  expect((await f.git("rev-parse", "HEAD")).stdout).toBe(head);
  expect(f.read()?.branch).toBe("feature/after");

  metadata.writeSession(f.dataDir, { ...f.record, branch: "feature/before" });
  await expect(f.propose()).rejects.toMatchObject({
    statusCode: 400,
    message: "Interface approval repository/branch mismatch",
  });
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)).toBeNull();
  const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
  await f.rename("feature/after");
  expect(renameGit).not.toHaveBeenCalled();
  expect(f.read()?.branch).toBe("feature/after");

  const ref = "refs/heads/feature/after";
  const removeTip = () => f.git("update-ref", "-d", ref, head.trim());
  const restoreTip = () => f.git("update-ref", ref, head.trim());
  const beforeProposal = f.bytes();
  await removeTip();
  expect((await f.git("symbolic-ref", "HEAD")).stdout.trim()).toBe(ref);
  await expect(f.propose()).rejects.toMatchObject({
    statusCode: 400,
    message: "Interface approval repository/branch mismatch",
  });
  expect(f.bytes()).toEqual(beforeProposal);
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)).toBeNull();
  await restoreTip();

  await f.propose();
  const pending = metadata.readInterfaceConsent(f.dataDir, f.record.id);
  if (!pending) throw new Error("Missing fixture consent");
  expect(pending).toMatchObject({
    branch: "feature/after",
    repository: "fixture-owner/fixture-repo",
    authority: f.record.id,
    generation: 1,
  });
  expect(f.read()?.taskStatus?.consentChallenge).toBe(pending.challenge);
  const answer = (challenge: string) =>
    f.service.answerRequest(f.record.id, {
      kind: "consent_decision",
      challenge,
      decision: "approved",
    });
  await expect(answer("stale-fixture-challenge")).rejects.toMatchObject({ reason: "superseded" });
  await f.git("checkout", "--detach", "HEAD");
  await expect(f.propose()).rejects.toMatchObject({
    statusCode: 400,
    message: "Interface approval repository/branch mismatch",
  });
  await expect(answer(pending.challenge)).rejects.toMatchObject({ reason: "task-changed" });
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)).toEqual(pending);
  expect(send).not.toHaveBeenCalled();

  // Reattach to the exact ref at the same commit despite the colliding tag.
  await f.git("symbolic-ref", "HEAD", ref);
  await removeTip();
  const beforeAnswer = f.bytes();
  const consentFile = join(f.dataDir, "interface-consent", `${f.record.id}.json`);
  const consentBeforeAnswer = readFileSync(consentFile);
  await expect(answer(pending.challenge)).rejects.toMatchObject({ reason: "task-changed" });
  expect(f.bytes()).toEqual(beforeAnswer);
  expect(readFileSync(consentFile)).toEqual(consentBeforeAnswer);
  expect(send).not.toHaveBeenCalled();
  await restoreTip();
  await answer(pending.challenge);
  expect(metadata.readInterfaceConsent(f.dataDir, f.record.id)).toMatchObject({
    branch: "feature/after",
    challenge: pending.challenge,
    decision: "approved",
  });
  expect(send).toHaveBeenCalledOnce();
  expect((await f.git("rev-parse", "HEAD")).stdout).toBe(head);
});

it("branch binding: nested project records share the same canonical checkout", async () => {
  const f = await fixture(true);
  const sibling = f.sibling({ worktreePath: f.repo });
  await f.rename("feature/after");
  expect(f.read()).toMatchObject({ branch: "feature/after", worktreePath: f.record.worktreePath });
  expect(f.read(sibling.id)).toMatchObject({ branch: "feature/after", worktreePath: f.repo });
});

it("branch binding: rejects a member in a separate linked checkout of the same repo", async () => {
  const f = await fixture();
  const linked = join(f.dir, "linked");
  await f.git("worktree", "add", "--detach", linked);
  const sibling = f.sibling({ worktreePath: linked });
  const before = f.bytes(sibling.id);
  await expect(f.rename("feature/after")).rejects.toMatchObject({ statusCode: 409 });
  expect(f.bytes(sibling.id)).toEqual(before);
  expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/before");
});

it("branch binding: rechecks member bindings after probing a nested checkout path", async () => {
  const f = await fixture(true);
  const sibling = f.sibling({ worktreePath: f.repo });
  const readRoot = workspace.readGitWorkspaceRoot;
  vi.spyOn(workspace, "readGitWorkspaceRoot").mockImplementation(async (path) => {
    const root = await readRoot(path);
    if (path === f.repo) metadata.writeSession(f.dataDir, { ...sibling, worktreePath: f.dir });
    return root;
  });
  const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
  await expect(f.rename("feature/after")).rejects.toMatchObject({ statusCode: 409 });
  expect(renameGit).not.toHaveBeenCalled();
  expect(f.read()?.branch).toBe("feature/before");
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

it("branch binding: an updated sibling can retry a partial rename without changing Git", async () => {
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
  const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
  await f.service.renameBranch("fixture-sibling", {
    name: "feature/after",
    project: "fixture",
    cwdRoot: f.repo,
  });
  expect(renameGit).not.toHaveBeenCalled();
  expect(f.read()?.branch).toBe("feature/after");
});

it("branch binding: same-name repair rejects multiple stale branches", async () => {
  const f = await fixture();
  const sibling = f.sibling({ branch: "feature/third" });
  await f.git("branch", "-m", "feature/after");
  const anchorBefore = f.bytes();
  const memberBefore = f.bytes(sibling.id);
  await expect(f.rename("feature/after")).rejects.toMatchObject({ statusCode: 409 });
  expect(f.bytes()).toEqual(anchorBefore);
  expect(f.bytes(sibling.id)).toEqual(memberBefore);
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
  const send = vi.spyOn(f.service, "send").mockResolvedValue(sessionView(f.record));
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
      undefined,
    ),
  ).rejects.toThrow("workspace binding changed");
  expect(f.read(child.id)).toBeNull();
});

it("branch binding: default reuse waits for rename then rejects its stale placeholder", async () => {
  const f = await fixture();
  const child = { ...f.record, id: "fixture-child", workspaceId: f.record.id };
  let notifyEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    notifyEntered = resolve;
  });
  let resumeGit!: () => void;
  const release = new Promise<void>((resolve) => {
    resumeGit = resolve;
  });
  const renameGit = workspace.renameWorkspaceBranch;
  vi.spyOn(workspace, "renameWorkspaceBranch").mockImplementation(async (...args) => {
    notifyEntered();
    await release;
    await renameGit(...args);
  });
  const rename = f.rename("feature/after");
  await Promise.race([
    entered,
    rename.then(() => {
      throw new Error("Rename completed before entering the Git fixture");
    }),
  ]);

  const prepare = vi.fn();
  const written = vi.fn();
  const reuse = internals(f.service).persistSpawnPlaceholder(
    child,
    false,
    { workspaceId: f.record.id },
    false,
    written,
    undefined,
    undefined,
    prepare,
  );
  const rejected = expect(reuse).rejects.toThrow("workspace binding changed");
  try {
    expect(prepare).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
  } finally {
    resumeGit();
    await Promise.all([rename, rejected]);
  }
  expect(f.read()?.branch).toBe("feature/after");
  expect(f.read(child.id)).toBeNull();
  expect(prepare).not.toHaveBeenCalled();
  expect(written).not.toHaveBeenCalled();
});

it("branch binding: rename refuses changed membership when default reuse writes first", async () => {
  const f = await fixture();
  const child = { ...f.record, id: "fixture-child", workspaceId: f.record.id };
  const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");
  let rename!: Promise<SessionView>;
  await internals(f.service).persistSpawnPlaceholder(
    child,
    false,
    { workspaceId: f.record.id },
    false,
    () => {},
    undefined,
    undefined,
    () => {
      rename = f.rename("feature/after");
    },
  );
  await expect(rename).rejects.toMatchObject({ statusCode: 409 });
  expect(renameGit).not.toHaveBeenCalled();
  expect(f.read(child.id)?.branch).toBe("feature/before");
  expect(f.read()?.branch).toBe("feature/before");
  expect(await workspace.readCurrentBranch(f.repo)).toBe("feature/before");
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
      undefined,
      undefined,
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

it("branch binding: direct rename and same-name repair preserve trailing Unicode space", async () => {
  const f = await fixture(false, "^feature/[a-z]+\u00a0?$");
  const name = "feature/after\u00a0";
  const ref = `refs/heads/${name}\n`;
  const renameGit = vi.spyOn(workspace, "renameWorkspaceBranch");

  await expect(f.rename(name)).resolves.toMatchObject({ branch: name });
  expect((await f.git("symbolic-ref", "HEAD")).stdout).toBe(ref);
  const renamed = f.read();
  if (!renamed) throw new Error("Missing renamed fixture");
  expect(renamed.branch).toBe(name);
  metadata.writeSession(f.dataDir, { ...renamed, branch: f.record.branch });

  await expect(f.rename(name)).resolves.toMatchObject({ branch: name });
  expect((await f.git("symbolic-ref", "HEAD")).stdout).toBe(ref);
  expect(f.read()?.branch).toBe(name);
  expect(renameGit).toHaveBeenCalledExactlyOnceWith(f.repo, f.record.branch, name);
});
