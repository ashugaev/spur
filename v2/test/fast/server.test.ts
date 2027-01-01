import * as fs from "node:fs";
import * as hostMemory from "../../src/host-memory.js";
import * as configuredSources from "../../src/event-sources/index.js";
import * as configuredTriggers from "../../src/triggers.js";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseDocument } from "yaml";
import { logSpurEvent, readEventLog, resetEventLogCollapse } from "../../src/event-log.js";
import { AutoPingService, autoPingRouteFingerprint } from "../../src/auto-ping.js";
import { _resetGhPathCacheForTests } from "../../src/gh.js";
import { loadConfig } from "../../src/config.js";
import {
  archiveSessions,
  readArchivedSession,
  readAvailableBacklogItems,
  replaceAvailableBacklogItems,
  writeSession,
} from "../../src/metadata.js";
import { sessionArtifactsDir } from "../../src/session-artifacts.js";
import { createGcDeps } from "../../src/session-gc.js";
import { createSourceWorkbench, startServer, type StartedServer } from "../../src/server.js";
import type { SessionSummaryPage } from "../../src/session-summary.js";
import { AgentModelError, AgentReasoningEffortError } from "../../src/agents/models.js";
import { AuthProxy } from "../../src/auth-proxy.js";
import { PrAlertOwnerRequestError } from "../../src/pr-alert-owner.js";
import { TodoEmptyLedgerError, TodoOpenWorkError } from "../../src/todo.js";
import {
  buildForeignAgentProcessMessage,
  ForeignAgentProcessError,
  IdempotencyKeyConflictError,
  InvalidIdempotencyKeyError,
  LaunchPromptPendingError,
  NativePromptActiveError,
  OpenPrActionRequiredError,
  QueueDeliveryInFlightError,
  RateLimitClearError,
  SessionEndedError,
  SessionNotReopenableError,
  SessionNotRestorableError,
  SessionRateLimitedError,
  SessionResourceNotFoundError,
  SessionStartingError,
  SidecarPortConflictError,
  SidecarProbeUnresponsiveError,
  SpawnBatchConflictError,
  SessionService,
} from "../../src/session-service.js";
import { RequestSupersededError, type RequestAnswer } from "../../src/session-request.js";
import { ConsentRejectedError } from "../../src/review-interface-consent.js";
import type {
  AvailableBacklogItem,
  SessionRecord,
  SessionView,
  SidecarStopView,
  SpawnSessionResponse,
} from "../../src/types.js";
import {
  type ConfigRegistryFile,
  readConfigRegistryFile,
  writeConfigRegistryFile,
} from "../../src/registry.js";
import { deleteWorkspaceState, writeWorkspaceState } from "../../src/workspace-store.js";
import { startOnFreePort } from "../helpers/common.js";

async function startFixtureServer(
  configPath: string,
  logger?: Parameters<typeof startServer>[1],
  options: {
    testOverrides?: Parameters<typeof startServer>[2];
    // Registry and event-log setup can run before the HTTP bind fails.
    prepareAttempt?: () => Promise<void>;
  } = {},
) {
  const config = parseDocument(await readFile(configPath, "utf8"));
  const [parseError] = config.errors;
  if (parseError) throw parseError;
  config.setIn(["tmux", "socketName"], basename(dirname(configPath)));
  return startOnFreePort(
    (_port, path) => startServer(path, logger, options.testOverrides),
    async (port) => {
      await options.prepareAttempt?.();
      config.setIn(["server", "port"], port);
      await writeFile(configPath, config.toString());
      return configPath;
    },
  );
}

function seedSendTarget(dataDir: string, repoDir: string): void {
  writeSession(dataDir, {
    id: "demo-1",
    project: "demo",
    agent: "claude",
    prompt: "fixture",
    branch: "main",
    worktree: false,
    worktreePath: repoDir,
    tmuxSession: "demo-1",
    launchCommand: "claude",
    status: "stopped",
    createdAt: "2026-04-15T00:00:00.000Z",
    updatedAt: "2026-04-15T00:00:00.000Z",
  });
}

describe("startServer", () => {
  it("pages scoped session summaries before enrichment and keeps legacy lists and detail", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-summary-server-"));
    const dataDir = join(root, "data");
    const configPath = join(root, "config.yaml");
    await writeFile(
      configPath,
      `server: {host: 127.0.0.1}\ndataDir: ${dataDir}\nworktreeDir: ${join(root, "worktrees")}\n`,
    );
    const task = ` ${"😀".repeat(160_000)} unique-tail`;
    const stamp = "2026-12-21T00:00:00.000Z";
    const seed = (
      id: string,
      project: string,
      status: SessionRecord["status"],
      retainInList?: true,
      title = "A".repeat(50_000) + " title-tail",
      links: NonNullable<SessionRecord["slots"]>["links"] = [],
    ) =>
      writeSession(dataDir, {
        id,
        project,
        agent: "codex",
        prompt: task,
        originalTaskPrompt: task,
        branch: id,
        worktree: false,
        worktreePath: root,
        tmuxSession: id,
        launchCommand: "codex",
        createdAt: stamp,
        updatedAt: stamp,
        status,
        ...(status === "stopped" ? { stopReason: "manual_pause" } : {}),
        ...(retainInList ? { retainInList } : {}),
        slots: { title, links },
      });
    seed("api-01", "api", "stopped", undefined, undefined, [
      ...Array.from({ length: 24 }, (_, index) => ({
        label: `custom-${index}`,
        url: `https://example.com/${index}`,
      })),
      { label: "pr", url: "https://github.com/example/project/pull/7" },
    ]);
    seed("api-02", "api", "stopped");
    seed("api-03", "api", "completed");
    seed("api-04", "api", "killed");
    seed("api-05", "api", "killed", true);
    seed("web-01", "web", "stopped");
    const { server, port } = await startFixtureServer(configPath, { info() {}, warn() {} });
    const url = `http://127.0.0.1:${port}/sessions`;
    const readSummary = async (response: Response) => (await response.json()) as SessionSummaryPage;
    try {
      const query = `${url}?view=summary&project=api&limit=1&search=unique-tail`;
      const response = await fetch(query);
      expect(response.status).toBe(200);
      const text = await response.clone().text();
      expect(Buffer.byteLength(text)).toBeLessThan(8192);
      const first = await readSummary(response);
      expect(first.sessions).toMatchObject([
        {
          id: "api-01",
          status: "stopped",
          state: "stopped",
          taskMatches: true,
          lifecycle: { instanceId: response.headers.get("x-spur-lifecycle-instance-id") },
        },
      ]);
      const [firstRow] = first.sessions;
      expect(firstRow).not.toHaveProperty("originalTaskPrompt");
      expect(firstRow?.slots?.title).toHaveLength(257);
      expect(firstRow?.slots?.links).toContainEqual({
        label: "pr",
        url: "https://github.com/example/project/pull/7",
      });
      expect(firstRow?.slots?.links).toHaveLength(24);
      expect(first.nextCursor).toEqual(expect.any(String));
      const byTitle = await readSummary(
        await fetch(`${url}?view=summary&project=api&limit=1&search=title-tail`),
      );
      expect(byTitle.sessions[0]?.taskMatches).toBe(true);
      const next = await readSummary(await fetch(`${query}&cursor=${first.nextCursor}`));
      expect(next.sessions.map((row) => row.id)).toEqual(["api-02"]);
      expect(next.nextCursor).toBeNull();

      const states = await readSummary(
        await fetch(`${url}?view=summary&project=api&project=web&state=stopped`),
      );
      expect(states.sessions.map((row) => row.id)).toEqual(["api-01", "api-02", "web-01"]);
      const history = await readSummary(
        await fetch(`${url}?view=summary&scope=history&project=api`),
      );
      expect(history.sessions.map((row) => row.id)).toEqual(["api-03", "api-05"]);

      const historyCheck = `${url}?view=summary&project=api&checkHistory=1`;
      const previousRevision = (await readSummary(await fetch(historyCheck))).historyRevision;
      const opened = await fetch(`${url}/api-03/opened`, { method: "POST" });
      expect(opened.status).toBe(200);
      const openedHistory = await readSummary(
        await fetch(`${url}?view=summary&scope=history&project=api`),
      );
      expect(openedHistory.sessions[0]).toMatchObject({
        id: "api-03",
        updatedAt: stamp,
        lastOpenedAt: expect.any(String),
        lifecycle: { revision: history.sessions[0]?.lifecycle.revision },
      });
      const version = (await readSummary(await fetch(historyCheck))).historyRevision;
      expect(version).not.toBe(previousRevision);
      expect(version).toEqual(expect.any(String));
      seed("web-02", "web", "completed");
      expect((await readSummary(await fetch(historyCheck))).historyRevision).toBe(version);
      seed("api-06", "api", "completed");
      const completedVersion = (await readSummary(await fetch(historyCheck))).historyRevision;
      expect(completedVersion).not.toBe(version);
      seed("api-06", "api", "completed", undefined, "Updated title");
      expect((await readSummary(await fetch(historyCheck))).historyRevision).not.toBe(
        completedVersion,
      );

      const detail = await (await fetch(`${url}/api-03`)).json();
      expect(detail).toMatchObject({ prompt: task });
      const legacy = await (await fetch(`${url}?view=dashboard&includeCompleted=1`)).json();
      expect(legacy).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "api-03", prompt: task, originalTaskPrompt: task }),
          expect.objectContaining({ id: "web-01" }),
        ]),
      );
      expect((await fetch(`${query}&cursor=bad`)).status).toBe(400);
      expect((await fetch(`${url}?view=summary&limit=101`)).status).toBe(400);
    } finally {
      await server.stop();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("uses current workspace links for cached siblings across summary pages", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-summary-links-"));
    const dataDir = join(root, "data");
    const configPath = join(root, "config.yaml");
    await writeFile(
      configPath,
      `server: {host: 127.0.0.1}\ndataDir: ${dataDir}\nworktreeDir: ${join(root, "worktrees")}\n`,
    );
    const stamp = "2026-12-21T00:00:00.000Z";
    const oldLink = { label: "tracker", url: "https://example.com/tasks/old" };
    const newLink = { label: "tracker", url: "https://example.com/tasks/new" };
    for (const id of ["api-owner", "api-sibling"]) {
      writeSession(dataDir, {
        id,
        project: "api",
        agent: "codex",
        prompt: "Synthetic task",
        branch: id,
        worktree: false,
        worktreePath: root,
        workspaceId: "api-owner",
        tmuxSession: id,
        launchCommand: "codex",
        createdAt: stamp,
        updatedAt: stamp,
        status: "stopped",
        stopReason: "manual_pause",
      });
    }
    writeWorkspaceState(dataDir, "api-owner", { slots: { links: [oldLink] } });
    // Keep the initial dashboard snapshot warm while the workspace owner changes.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { server, port } = await startFixtureServer(configPath, { info() {}, warn() {} });
      const url = `http://127.0.0.1:${port}/sessions`;
      const readPage = async (link: typeof oldLink, cursor?: string) => {
        const params = new URLSearchParams({
          view: "summary",
          project: "api",
          state: "stopped",
          link: `${link.label}=${link.url}`,
          limit: "1",
        });
        if (cursor !== undefined) params.set("cursor", cursor);
        const response = await fetch(`${url}?${params}`);
        expect(response.status).toBe(200);
        return (await response.json()) as SessionSummaryPage;
      };
      try {
        const dashboard = await fetch(`${url}?view=dashboard`);
        expect(dashboard.status).toBe(200);
        expect(await dashboard.json()).toMatchObject(
          expect.arrayContaining([
            expect.objectContaining({ id: "api-sibling", slots: { links: [oldLink] } }),
          ]),
        );
        const siblingPath = join(dataDir, "sessions", "api", "api-sibling.json");
        const siblingBefore = await readFile(siblingPath, "utf8");
        const update = await fetch(`${url}/api-owner/slots`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ links: [newLink] }),
        });
        expect(update.status).toBe(200);
        expect(await readFile(siblingPath, "utf8")).toBe(siblingBefore);

        const first = await readPage(newLink);
        expect(first.sessions).toMatchObject([{ id: "api-owner", slots: { links: [newLink] } }]);
        expect(first.nextCursor).toEqual(expect.any(String));
        const second = await readPage(newLink, first.nextCursor ?? undefined);
        expect(second.sessions).toMatchObject([{ id: "api-sibling", slots: { links: [newLink] } }]);
        expect(second.nextCursor).toBeNull();
        expect(await readPage(oldLink)).toEqual({ sessions: [], nextCursor: null });
      } finally {
        await server.stop();
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("refuses agent rate-limit clear before mutation and accepts headerless force", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-rate-limit-clear-server-"));
    const configPath = join(root, "config.yaml");
    await writeFile(
      configPath,
      `server: {host: 127.0.0.1}\ndataDir: ${join(root, "data")}\nworktreeDir: ${join(root, "worktrees")}\n`,
    );
    const clear = vi.spyOn(SessionService.prototype, "clearRateLimit").mockResolvedValue({
      sessionId: "api-1",
      state: "waiting",
      deliveryScheduled: false,
    });
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });
    try {
      const url = `http://127.0.0.1:${port}/sessions/api-1/rate-limit/clear`;
      const denied = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-spur-caller-session": "agent-1" },
        body: JSON.stringify({ force: true }),
      });
      expect(denied.status).toBe(403);
      expect(clear).not.toHaveBeenCalled();
      const deniedMcp = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-spur-origin": "mcp" },
        body: JSON.stringify({ force: true }),
      });
      expect(deniedMcp.status).toBe(403);
      expect(clear).not.toHaveBeenCalled();
      const accepted = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-spur-origin": "cli" },
        body: JSON.stringify({ force: true }),
      });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({
        sessionId: "api-1",
        state: "waiting",
        deliveryScheduled: false,
      });
      expect(clear).toHaveBeenCalledWith("api-1", true, "cli");
      clear.mockRejectedValueOnce(
        new RateLimitClearError(
          "Quota exhausted; reset 2026-03-18T11:00:00Z",
          "2026-03-18T11:00:00Z",
        ),
      );
      const exhausted = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(exhausted.status).toBe(409);
      expect(await exhausted.json()).toEqual({
        error: "Quota exhausted; reset 2026-03-18T11:00:00Z",
        resetAt: "2026-03-18T11:00:00Z",
      });
    } finally {
      await server.stop();
      clear.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
  it.each([
    { method: "spawn", path: "/sessions", kind: "invalid", status: 400 },
    { method: "spawnInBackground", path: "/sessions/background", kind: "conflict", status: 409 },
  ] as const)(
    "PR alert ownership HTTP $status at $path preserves native intent and error payload",
    async ({ method, path, kind, status }) => {
      const root = await mkdtemp(join(tmpdir(), "spur-pr-alert-http-"));
      const configPath = join(root, "spur.yaml");
      await mkdir(join(root, "repo"));
      await writeFile(
        configPath,
        [
          "server:",
          "  host: 127.0.0.1",
          `dataDir: ${join(root, "data")}`,
          `worktreeDir: ${join(root, "worktrees")}`,
          "projects:",
          "  demo:",
          `    path: ${join(root, "repo")}`,
        ].join("\n"),
      );
      const error = new PrAlertOwnerRequestError(kind, "owner admission rejected");
      const spawn = vi.spyOn(SessionService.prototype, method).mockRejectedValue(error);
      let server: StartedServer | undefined;
      try {
        const started = await startFixtureServer(configPath);
        server = started.server;
        const { port } = started;
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project: "demo", prompt: "owner", prAlertOwner: true }),
        });
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({
          code: `pr_alert_owner_${kind}`,
          error: error.message,
        });
        expect(spawn.mock.calls[0]?.[0]).toMatchObject({ prAlertOwner: true });
      } finally {
        spawn.mockRestore();
        await server?.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it("wires source attachment preparation to the requested session", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-source-preparation-"));
    const configPath = join(root, "config.yaml");
    await writeFile(
      configPath,
      `server: {host: 127.0.0.1}\ndataDir: ${join(root, "data")}\nworktreeDir: ${join(root, "worktrees")}\n`,
    );
    const sources = vi.spyOn(configuredSources, "startConfiguredSources").mockResolvedValue({
      activateJiraIntake: vi.fn(),
      stop: vi.fn(),
      telegramBotIdentity: () => null,
      clearPollDisabledOverride: () => null,
    });
    const prepare = vi
      .spyOn(SessionService.prototype, "prepareSourceMessage")
      .mockReturnValue("saved refs");
    const send = vi.spyOn(SessionService.prototype, "send");
    const { server } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });
    try {
      const callback = sources.mock.calls[0]?.[0].prepareSessionMessage;
      expect(callback).toBeDefined();
      const request = { message: "inspect", attachments: [{ name: "file.bin", data: "eA==" }] };
      expect(await callback?.("target-session", request)).toBe("saved refs");
      expect(prepare).toHaveBeenCalledExactlyOnceWith("target-session", request);
      expect(send).not.toHaveBeenCalled();
    } finally {
      await server.stop();
      sources.mockRestore();
      prepare.mockRestore();
      send.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("GET source-info returns association, absence, and unknown-session 404", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-source-info-server-"));
    const configPath = join(root, "config.yaml");
    await writeFile(
      configPath,
      `server: {host: 127.0.0.1}\ndataDir: ${join(root, "data")}\nworktreeDir: ${join(root, "worktrees")}\n`,
    );
    const sourceInfo = vi
      .spyOn(SessionService.prototype, "sourceInfo")
      .mockReturnValueOnce({
        sessionId: "api-1",
        source: "telegram",
        projectId: "api",
        sourceId: "chat",
        chatId: -1001,
        messageThreadId: 22,
        bot: { id: 44 },
      })
      .mockReturnValueOnce({ sessionId: "api-2", source: null })
      .mockImplementationOnce(() => {
        throw new SessionResourceNotFoundError("Session not found: missing");
      });
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });
    try {
      const associated = await fetch(`http://127.0.0.1:${port}/sessions/api-1/source-info`);
      expect(associated.status).toBe(200);
      expect(await associated.json()).toEqual({
        sessionId: "api-1",
        source: "telegram",
        projectId: "api",
        sourceId: "chat",
        chatId: -1001,
        messageThreadId: 22,
        bot: { id: 44 },
      });
      const absent = await fetch(`http://127.0.0.1:${port}/sessions/api-2/source-info`);
      expect(absent.status).toBe(200);
      expect(await absent.json()).toEqual({ sessionId: "api-2", source: null });
      expect((await fetch(`http://127.0.0.1:${port}/sessions/missing/source-info`)).status).toBe(
        404,
      );
      expect(sourceInfo.mock.calls).toEqual([["api-1"], ["api-2"], ["missing"]]);
    } finally {
      await server.stop();
      sourceInfo.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("accepts a source-reply body over 1 MB for images", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-source-reply-server-"));
    const configPath = join(root, "config.yaml");
    await writeFile(
      configPath,
      `server: {host: 127.0.0.1}\ndataDir: ${join(root, "data")}\nworktreeDir: ${join(root, "worktrees")}\n`,
    );
    const reply = vi.spyOn(SessionService.prototype, "replyToSource").mockResolvedValue({
      ok: true,
      source: "telegram",
      sessionId: "api-1",
      projectId: "api",
      sourceId: "chat",
      chatId: -1001,
      images: 1,
    });
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });
    try {
      const data = "A".repeat(2_000_000);
      const response = await fetch(`http://127.0.0.1:${port}/sessions/api-1/source-reply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "look", images: [{ name: "a.png", data }] }),
      });
      expect(response.status).toBe(200);
      expect(reply).toHaveBeenCalledWith("api-1", {
        message: "look",
        images: [{ name: "a.png", data }],
      });
    } finally {
      await server.stop();
      reply.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["spawn", "respawn", "handoff"] as const)(
    "returns a client error for rejected %s reasoning effort",
    async (operation) => {
      const root = await mkdtemp(join(tmpdir(), "spur-server-effort-"));
      const repoDir = join(root, "repo");
      await mkdir(repoDir);
      const configPath = join(root, "spur.yaml");
      await writeFile(
        configPath,
        [
          "server:",
          "  host: 127.0.0.1",
          `dataDir: ${join(root, "data")}`,
          `worktreeDir: ${join(root, "worktrees")}`,
          "projects:",
          "  demo:",
          `    path: ${repoDir}`,
        ].join("\n"),
      );
      const serviceSpy = vi
        .spyOn(SessionService.prototype, operation)
        .mockRejectedValue(
          new AgentReasoningEffortError("reasoningEffort unsupported for selected model"),
        );
      const { server, port } = await startFixtureServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      });
      try {
        const path = operation === "spawn" ? "/sessions" : `/sessions/demo-1/${operation}`;
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            project: "demo",
            prompt: "hi",
            agent: "codex",
            reasoningEffort: "ultra",
          }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: "reasoningEffort unsupported for selected model",
        });
        expect(serviceSpy).toHaveBeenCalledWith(
          ...(operation === "spawn" ? [] : ["demo-1"]),
          expect.objectContaining({ reasoningEffort: "ultra" }),
          ...(operation === "spawn" ? [{ acceptQueued: true }] : []),
          ...(operation === "handoff" ? [undefined] : []),
        );
      } finally {
        serviceSpy.mockRestore();
        await server.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["spawn", "respawn", "handoff"] as const)(
    "returns a client error for an unavailable codex model on %s",
    async (operation) => {
      const root = await mkdtemp(join(tmpdir(), "spur-server-model-"));
      const repoDir = join(root, "repo");
      await mkdir(repoDir);
      const configPath = join(root, "spur.yaml");
      await writeFile(
        configPath,
        [
          "server:",
          "  host: 127.0.0.1",
          `dataDir: ${join(root, "data")}`,
          `worktreeDir: ${join(root, "worktrees")}`,
          "projects:",
          "  demo:",
          `    path: ${repoDir}`,
        ].join("\n"),
      );
      const message = 'Codex model "auto" is not available; available: gpt-5';
      const serviceSpy = vi
        .spyOn(SessionService.prototype, operation)
        .mockRejectedValue(new AgentModelError(message));
      const { server, port } = await startFixtureServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      });
      try {
        const path = operation === "spawn" ? "/sessions" : `/sessions/demo-1/${operation}`;
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project: "demo", prompt: "hi", agent: "codex", model: "auto" }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: message });
      } finally {
        serviceSpy.mockRestore();
        await server.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects a missing non-default config path without bootstrapping it on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const configPath = join(root, "does-not-exist", "spur.yaml");

    await expect(
      startServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      }),
    ).rejects.toThrow("does not exist");

    expect(fs.existsSync(configPath)).toBe(false);
  });

  const autoPingServerTest = async (): Promise<void> => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
        "    sources:",
        "      pr-watch:",
        "        type: github",
        "    triggers:",
        "      notify:",
        "        source: pr-watch",
        "        event: github:comment",
        "        send: {}",
      ].join("\n"),
      "utf8",
    );
    writeSession(dataDir, {
      id: "demo-1",
      project: "demo",
      agent: "claude",
      prompt: "ship it",
      branch: "main",
      worktree: false,
      worktreePath: repoDir,
      tmuxSession: "demo-1",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "stopped",
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    });
    const policy = new AutoPingService(dataDir);
    const routeFingerprint = autoPingRouteFingerprint({
      version: 1,
      projectId: "demo",
      triggerId: "notify",
      sourceId: "pr-watch",
      sourceType: "github",
      eventName: "github:comment",
      actionKind: "send",
      destination: { kind: "session", sessionId: "demo-1" },
      spawnDeskGroup: false,
    });
    policy.registerRoute(routeFingerprint, {
      version: 1,
      projectId: "demo",
      triggerId: "notify",
      sourceId: "pr-watch",
      sourceType: "github",
      eventName: "github:comment",
      actionKind: "send",
      destination: { kind: "session", sessionId: "demo-1" },
      spawnDeskGroup: false,
    });
    const item = {
      subject: "review:github:o/r#7",
      kind: "ci_failed",
      label: "until next commit",
      changeKey: "head-a",
    };
    const grant = policy.createGrant({
      routeFingerprint,
      destination: { kind: "session", sessionId: "demo-1" },
      actorSessionId: "demo-1",
      items: [item],
      untilChange: true,
    });
    const keyless = policy.createGrant({
      routeFingerprint,
      destination: { kind: "session", sessionId: "demo-1" },
      actorSessionId: "demo-1",
      items: [{ subject: item.subject, kind: item.kind, label: item.label }],
      untilChange: false,
    });
    policy.dispose();
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });
    const headers = {
      "content-type": "application/json",
      "x-spur-origin": "cli",
      "x-spur-caller-session": "demo-1",
    };
    const base = `http://127.0.0.1:${port}/sessions/demo-1/auto-ping-suppressions`;
    const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
      fetch(`${base}/${path}`, {
        method: "POST",
        headers: { ...headers, ...extra },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    try {
      for (const suffix of ["mute", "resume"]) {
        const malformed = await post(suffix, "{");
        expect(malformed.status).toBe(400);
        await expect(malformed.json()).resolves.toMatchObject({
          error: { code: "invalid_request", message: expect.any(String) },
        });
      }
      // Removed routes are gone.
      expect((await post("unsubscribe", { scope: "event", handle: grant.handle })).status).toBe(
        404,
      );
      expect((await post("sup-1/resume", {})).status).toBe(404);

      // Validation: reason required, 24h cap, until-change only when offered.
      expect((await post("mute", { handle: grant.handle, mode: "forever" })).status).toBe(400);
      expect(
        (await post("mute", { handle: grant.handle, mode: "for", durationMs: 3_600_000 })).status,
      ).toBe(400);
      expect(
        (
          await post("mute", {
            handle: grant.handle,
            mode: "for",
            durationMs: 25 * 3_600_000,
            reason: "x",
          })
        ).status,
      ).toBe(400);
      expect((await post("mute", { handle: keyless.handle, mode: "until_change" })).status).toBe(
        400,
      );
      // Another session cannot use the handle.
      expect(
        (
          await post(
            "mute",
            { handle: grant.handle, mode: "until_change" },
            {
              "x-spur-caller-session": "other",
            },
          )
        ).status,
      ).toBe(403);

      const muted = await post("mute", { handle: grant.handle, mode: "until_change" });
      expect(muted.status).toBe(200);
      const created = (await muted.json()) as {
        record: { suppressionId: string };
        created: boolean;
      };
      expect(created.created).toBe(true);

      // The owner check reads the record only; no full session view per request.
      const fullView = vi.spyOn(SessionService.prototype, "get");
      const list = await fetch(base, { headers });
      expect(fullView).not.toHaveBeenCalled();
      fullView.mockRestore();
      expect(list.status).toBe(200);
      const listed = (await list.json()) as Record<string, unknown>;
      expect(listed).toMatchObject({
        records: [{ suppressionId: created.record.suppressionId, mode: "until_change" }],
      });
      expect(listed).not.toHaveProperty("history");

      const resume = await post("resume", { handle: grant.handle });
      expect(resume.status).toBe(200);
      await expect(resume.json()).resolves.toMatchObject({ records: [], removed: true });
      expect((await post("resume", { handle: grant.handle, suppressionId: "x" })).status).toBe(400);

      const withHistory = await fetch(`${base}?all=1`, { headers });
      await expect(withHistory.json()).resolves.toMatchObject({
        records: [],
        history: [{ suppressionId: created.record.suppressionId, endReason: "resumed" }],
      });
      const historyDir = join(dataDir, "auto-ping-history");
      const [historyFile] = fs.readdirSync(historyDir);
      expect(fs.readFileSync(join(historyDir, historyFile ?? ""), "utf8")).not.toContain("ap1_");
    } finally {
      await server.stop();
      resetEventLogCollapse();
      await rm(root, { recursive: true, force: true });
    }
  };

  it("serves runtime info and stops cleanly in-process", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    // Pin the host sensors; lifecycle assertions must not depend on runner pressure.
    const memorySpy = vi.spyOn(hostMemory, "readHostMemory").mockReturnValue({
      totalBytes: 64_000_000_000,
      availableBytes: 32_000_000_000,
      swapTotalBytes: 8_000_000_000,
      swapFreeBytes: 8_000_000_000,
    });
    const cgroupSpy = vi.spyOn(hostMemory, "readCgroupMemorySnapshot").mockReturnValue(null);
    const pressureSpy = vi.spyOn(hostMemory, "readCgroupPressure").mockReturnValue(null);
    let server: StartedServer | undefined;
    let port: number;
    try {
      ({ server, port } = await startFixtureServer(
        configPath,
        { info: () => undefined, warn: () => undefined },
        { prepareAttempt: () => rm(dataDir, { recursive: true, force: true }) },
      ));
      const response = await fetch(`http://127.0.0.1:${port}/info`);
      expect(response.status).toBe(200);
      const info = (await response.json()) as { port: number; version?: unknown };
      expect(info).toMatchObject({
        ok: true,
        port,
      });
      expect(typeof info.version).toBe("string");

      const missing = await fetch(`http://127.0.0.1:${port}/missing`);
      expect(missing.status).toBe(404);
    } finally {
      try {
        await server?.stop();
      } finally {
        memorySpy.mockRestore();
        cgroupSpy.mockRestore();
        pressureSpy.mockRestore();
      }
    }

    const events = readEventLog(dataDir);
    expect(events[0]).toMatchObject({
      event: "daemon.registry.count",
      details: { read: 1, worktreeInternalDropped: 0 },
    });
    expect(events[1]).toMatchObject({
      event: "gh.poll_cycle",
      details: { cycle: "attention", calls: 0 },
    });
    expect(events.map((entry) => entry.event)).toEqual([
      "daemon.registry.count",
      "gh.poll_cycle",
      "daemon.startup.reconciled",
      "daemon.admission.startup",
      "daemon.started",
      "http.route.not_found",
      "daemon.stopping",
      "daemon.stopped",
    ]);
    expect(events.find((entry) => entry.event === "daemon.admission.startup")).toMatchObject({
      details: { cap: 100, capSource: "default", live: 0 },
    });
    await expect(fetch(`http://127.0.0.1:${port}/info`)).rejects.toThrow();
  });

  it(
    "mutes, lists, resumes and records history for an actor-bound auto-ping handle",
    autoPingServerTest,
  );

  it.each(["skipped", "failed"])(
    "exposes live reboot candidates to triggers until the restore batch is %s",
    async (outcome) => {
      const root = await mkdtemp(join(tmpdir(), "spur-server-reboot-candidates-"));
      const configPath = join(root, "spur.yaml");
      await writeFile(
        configPath,
        [
          "server: {host: 127.0.0.1}",
          `dataDir: ${join(root, "data")}`,
          `worktreeDir: ${join(root, "worktrees")}`,
          "projects:",
          `  enabled: {path: ${root}, restoreAfterReboot: true}`,
          `  disabled: {path: ${root}, restoreAfterReboot: false}`,
        ].join("\n"),
      );
      const candidates = [
        { id: "enabled-stopped", project: "enabled" },
        { id: "disabled-stopped", project: "disabled" },
      ];
      const reconcile = vi.spyOn(SessionService.prototype, "reconcileStoppedSessions");
      reconcile.mockResolvedValue({
        scanned: 2,
        drifted: 2,
        alive: 0,
        driftedSessions: candidates,
      });
      let releaseRestore!: () => void;
      const restoreGate = new Promise<void>((resolve) => {
        releaseRestore = resolve;
      });
      const restore = vi.spyOn(SessionService.prototype, "restoreRebootedSessions");
      restore.mockImplementation(async () => {
        await restoreGate;
        if (outcome === "failed") throw new Error("fixture reboot restore failed");
      });
      const triggers = vi.spyOn(configuredTriggers, "startConfiguredTriggers");
      const startup = startFixtureServer(configPath, { info() {}, warn() {} });
      try {
        await vi.waitFor(() => expect(restore).toHaveBeenCalledExactlyOnceWith(candidates));
        const deps = triggers.mock.calls[0]?.[0];
        if (!deps?.isRebootRestorePending) throw new Error("Missing reboot restore predicate");
        const { isRebootRestorePending: pending, sessionService } = deps;
        expect(pending("enabled-stopped")).toBe(true);
        expect(pending("disabled-stopped")).toBe(false);
        expect(pending("unknown")).toBe(false);

        const { enabled, disabled } = sessionService.config.projects;
        if (!enabled || !disabled) throw new Error("Missing fixture projects");
        sessionService.config = {
          ...sessionService.config,
          projects: {
            enabled: { ...enabled, restoreAfterReboot: false },
            disabled: { ...disabled, restoreAfterReboot: true },
          },
        };
        expect(pending("enabled-stopped")).toBe(false);
        expect(pending("disabled-stopped")).toBe(true);

        releaseRestore();
        await startup;
        expect(pending("enabled-stopped")).toBe(false);
        expect(pending("disabled-stopped")).toBe(false);
      } finally {
        releaseRestore();
        try {
          await (await startup).server.stop();
        } finally {
          triggers.mockRestore();
          restore.mockRestore();
          reconcile.mockRestore();
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );

  it("POST /sidecars/sweep defaults to report-only — reap absent kills nothing", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    // `findOrphanDaemonTrees` scans the whole host process table, unscoped
    // by worktreeDir (spur#859 B4) — hitting the real `/sidecars/sweep`
    // route on a host with even one leftover orphan daemon makes this
    // empty-sandbox assertion host-state-dependent. Inject the same
    // snapshot seam B4 added for the doctor check (collectHostInstallChecks)
    // here too, via startServer's test-only override, instead of masking
    // the symptom by stripping a volatile field from the comparison.
    const { server, port } = await startFixtureServer(
      configPath,
      { info: () => undefined, warn: () => undefined },
      {
        testOverrides: {
          sidecarSnapshot: async () => ({ ok: true, byPid: new Map(), byPgid: new Map() }),
        },
      },
    );

    try {
      const defaultResponse = await fetch(`http://127.0.0.1:${port}/sidecars/sweep`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(defaultResponse.status).toBe(200);
      const defaultResult = (await defaultResponse.json()) as {
        supported: boolean;
        leaked: unknown[];
        reaped: unknown[];
      };
      expect(defaultResult.reaped).toEqual([]);
      expect(defaultResult.leaked).toEqual([]);

      const reapResponse = await fetch(`http://127.0.0.1:${port}/sidecars/sweep`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reap: true }),
      });
      expect(reapResponse.status).toBe(200);
      const reapResult = (await reapResponse.json()) as {
        supported: boolean;
        leaked: unknown[];
        reaped: unknown[];
      };
      expect(reapResult.leaked).toEqual(defaultResult.leaked);
    } finally {
      await server.stop();
    }
  });

  it("reports an unbounded fleet cgroup once during startup", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-memory-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );
    vi.spyOn(SessionService.prototype, "getMemoryCeilingWarning").mockReturnValue({
      cgroupPath: "/system.slice/spur-daemon.service",
      memoryMaxUnlimited: true,
      memoryHighUnlimited: true,
      oomdPresent: false,
    });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    const { server } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const events = readEventLog(dataDir).filter(
        (entry) => entry.event === "daemon.memory.unbounded",
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        level: "warn",
        details: {
          cgroupPath: "/system.slice/spur-daemon.service",
          memoryMaxUnlimited: true,
          oomdPresent: false,
        },
      });
      expect(stderrSpy).toHaveBeenCalledWith(
        "Spur fleet cgroup /system.slice/spur-daemon.service has unlimited memory.max and systemd-oomd is absent\n",
      );
      expect(
        readEventLog(dataDir).filter((entry) => entry.event === "daemon.diagnostic"),
      ).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: expect.stringContaining("has unlimited memory.max"),
        }),
      );
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it("GET /headroom returns cap, projectCaps, live, projectedRoom, per-session rss, memory, and guard", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const session: SessionRecord = {
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "claude --dangerously-skip-permissions",
        status: "running",
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
      };
      writeSession(dataDir, session);

      const response = await fetch(`http://127.0.0.1:${port}/headroom`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        cap: { global: number; source: string; perSessionBytes: number; reserveFraction: number };
        projectCaps: Record<string, number>;
        live: { count: number; byProject: Record<string, number> };
        projectedRoom: number;
        sessions: Array<{ id: string; project: string; status: string; rssBytes: number }>;
        memory: unknown;
        guard: {
          enforce: boolean;
          minAvailableBytes: number;
          minFreeSwapBytes: number;
          crossed: boolean;
        };
      };
      expect(body.cap).toMatchObject({ global: 100, source: "default" });
      expect(body.live).toEqual({ count: 1, byProject: { demo: 1 } });
      expect(body.projectedRoom).toBe(body.cap.global - 1);
      expect(body.sessions).toEqual([
        { id: "demo-1", project: "demo", status: "running", rssBytes: expect.any(Number) },
      ]);
      expect(typeof body.guard.enforce).toBe("boolean");
      expect(typeof body.guard.crossed).toBe("boolean");
      expect(body.memory === null || typeof body.memory === "object").toBe(true);
      expect(body.projectCaps).toEqual({});
    } finally {
      await server.stop();
    }
  });

  it.each([
    { enabled: false, status: 400 },
    { enabled: true, status: 400 },
  ])(
    "POST /sessions/:id/switch-auth validates accounts with legacy menu=$enabled",
    async ({ enabled, status }) => {
      const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
      const repoDir = join(root, "repo");
      await mkdir(repoDir, { recursive: true });
      const configPath = join(root, "spur.yaml");
      await writeFile(
        configPath,
        [
          "server:",
          "  host: 127.0.0.1",
          `dataDir: ${join(root, "data")}`,
          `worktreeDir: ${join(root, "worktrees")}`,
          ...(enabled ? ["authRotation:", "  switchAuth: true"] : []),
          "projects:",
          "  demo:",
          `    path: ${repoDir}`,
        ].join("\n"),
        "utf8",
      );

      const { server, port } = await startFixtureServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      });

      try {
        const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/switch-auth`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountId: "" }),
        });
        expect(response.status).toBe(status);
      } finally {
        await server.stop();
      }
    },
  );

  it.each([
    { route: "/sessions", pressure: "cap" },
    { route: "/sessions/background", pressure: "cap" },
    { route: "/sessions", pressure: "memory" },
    { route: "/sessions/background", pressure: "memory" },
  ] as const)(
    "resource spawn queue HTTP: $route accepts under $pressure pressure",
    async ({ route, pressure }) => {
      const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
      const repoDir = join(root, "repo");
      const dataDir = join(root, "data");
      const worktreeDir = join(root, "worktrees");
      await mkdir(repoDir, { recursive: true });
      const configPath = join(root, "spur.yaml");
      await writeFile(
        configPath,
        [
          "server:",
          "  host: 127.0.0.1",
          `dataDir: ${dataDir}`,
          `worktreeDir: ${worktreeDir}`,
          "admission:",
          "  maxLiveSessions: 1",
          "  memoryGuard:",
          "    enforce: true",
          "    shedEnabled: false",
          "    minAvailableBytes: 1073741824",
          "    minFreeSwapBytes: 0",
          "    admissionFloorBytes: 4294967296",
          "    shedCriticalFloorBytes: 1073741824",
          "projects:",
          "  demo:",
          `    path: ${repoDir}`,
        ].join("\n"),
        "utf8",
      );

      const memorySpy = vi.spyOn(hostMemory, "readHostMemory").mockReturnValue({
        totalBytes: 64_000_000_000,
        availableBytes: pressure === "memory" ? 0 : 32_000_000_000,
        swapTotalBytes: 8_000_000_000,
        swapFreeBytes: 8_000_000_000,
      });
      const cgroupSpy = vi.spyOn(hostMemory, "readCgroupMemorySnapshot").mockReturnValue(null);
      const pressureSpy = vi.spyOn(hostMemory, "readCgroupPressure").mockReturnValue(null);
      let server: StartedServer | undefined;
      try {
        const started = await startFixtureServer(configPath, {
          info: () => undefined,
          warn: () => undefined,
        });
        server = started.server;
        const { port } = started;
        if (pressure === "cap") {
          writeSession(dataDir, {
            id: "demo-occupied",
            project: "demo",
            agent: "claude",
            prompt: "occupy the cap",
            branch: "main",
            worktree: false,
            worktreePath: repoDir,
            tmuxSession: "demo-occupied",
            launchCommand: "claude",
            status: "running",
            createdAt: "2026-04-15T00:00:00.000Z",
            updatedAt: "2026-04-15T00:00:00.000Z",
          });
        }

        const response = await fetch(`http://127.0.0.1:${port}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            project: "demo",
            prompt: "hello",
            branch: "feature/queued",
            model: "opus",
          }),
          signal: AbortSignal.timeout(3_000),
        });
        expect(response.status).toBe(201);
        const body = (await response.json()) as SessionView;
        expect(body).toMatchObject({
          id: expect.stringMatching(/^demo-/),
          project: "demo",
          prompt: "hello",
          branch: "feature/queued",
          model: "opus",
          status: "spawning",
          launchCommand: "",
          runtimeAlive: false,
          workspaceExists: false,
        });
        expect(fs.existsSync(body.worktreePath)).toBe(false);
        const headroom = await fetch(`http://127.0.0.1:${port}/headroom`);
        expect(await headroom.json()).toMatchObject({
          live: { count: pressure === "cap" ? 1 : 0 },
          projectedRoom: pressure === "cap" ? 0 : 1,
        });
        expect(
          readEventLog(dataDir).filter((entry) => entry.event === "session.spawn.failed"),
        ).toEqual([]);

        for (const invalid of [
          { request: { project: "missing" }, error: /Unknown project/ },
          { request: { mode: "missing" }, error: /Unknown mode/ },
          { request: { branch: "" }, error: /branch must be a non-empty string/ },
        ]) {
          const invalidResponse = await fetch(`http://127.0.0.1:${port}${route}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ project: "demo", prompt: "invalid", ...invalid.request }),
            signal: AbortSignal.timeout(3_000),
          });
          expect(invalidResponse.status).toBeGreaterThanOrEqual(400);
          expect(invalidResponse.status).not.toBe(429);
          expect(await invalidResponse.json()).toMatchObject({
            error: expect.stringMatching(invalid.error),
          });
        }
      } finally {
        try {
          await server?.stop();
        } finally {
          memorySpy.mockRestore();
          cgroupSpy.mockRestore();
          pressureSpy.mockRestore();
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );

  it("flushes a pending collapsed warn before the final daemon.stopped log", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      // All three fall inside the default 60s collapse window: the first
      // writes immediately, the next two are suppressed (suppressedCount 2).
      logSpurEvent(dataDir, {
        event: "session.wake.interval_failed",
        level: "warn",
        message: "first",
      });
      logSpurEvent(dataDir, {
        event: "session.wake.interval_failed",
        level: "warn",
        message: "second",
      });
      logSpurEvent(dataDir, {
        event: "session.wake.interval_failed",
        level: "warn",
        message: "third",
      });
    } finally {
      await server.stop();
    }

    const events = readEventLog(dataDir);
    const summaryIndex = events.findIndex((entry) => entry.details?.["suppressedCount"] === 2);
    const stoppedIndex = events.findIndex((entry) => entry.event === "daemon.stopped");
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(stoppedIndex).toBeGreaterThan(summaryIndex);
  });

  it("force closes active requests during stop", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalList = SessionService.prototype.list;
    let markListCalled: () => void = () => undefined;
    const listCalled = new Promise<void>((resolve) => {
      markListCalled = resolve;
    });
    SessionService.prototype.list = async function mockList() {
      markListCalled();
      return await new Promise<SessionView[]>(() => undefined);
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    let stopped = false;
    try {
      const requestResult = fetch(`http://127.0.0.1:${port}/sessions`).catch(
        (error: unknown) => error,
      );
      await listCalled;

      const startedAt = Date.now();
      await server.stop();
      stopped = true;
      expect(Date.now() - startedAt).toBeLessThan(6_500);

      const result = await requestResult;
      expect(result).toBeInstanceOf(Error);
    } finally {
      SessionService.prototype.list = originalList;
      if (!stopped) {
        await server.stop();
      }
    }
  }, 8_000);

  it("runs shutdown teardown once for concurrent stop() calls", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    await Promise.all([server.stop(), server.stop(), server.stop()]);

    const stoppedEvents = readEventLog(dataDir).filter((entry) => entry.event === "daemon.stopped");
    expect(stoppedEvents).toHaveLength(1);
  });

  it("completes shutdown and warns when the background-spawn drain never settles", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    // The drain hangs forever; the withTimeout(5s) bound in shutdown() must trip and
    // let shutdown finish. Fake timers fire that 5s bound without a real wait while the
    // HTTP close path (real I/O, unaffected by fake timers) still resolves on `await`.
    vi.spyOn(server, "settleBackgroundSpawns").mockReturnValue(new Promise<void>(() => undefined));
    vi.useFakeTimers();
    try {
      const stopped = server.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(stopped).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }

    const events = readEventLog(dataDir).map((entry) => entry.event);
    expect(events).toContain("daemon.shutdown.spawn_drain_timeout");
    // Drain failure must not abort shutdown: daemon.stopped still fires afterwards.
    expect(events.indexOf("daemon.stopped")).toBeGreaterThan(
      events.indexOf("daemon.shutdown.spawn_drain_timeout"),
    );
  });

  it("keeps the SIGTERM listener registered via process.on (not process.once), so a repeat signal during shutdown re-enters instead of terminating the process", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const beforeStartCount = process.listenerCount("SIGTERM");
    const { server } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });
    const afterStartCount = process.listenerCount("SIGTERM");
    expect(afterStartCount).toBe(beforeStartCount + 1);

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    try {
      process.emit("SIGTERM");
      // `process.once` would already have deregistered the listener synchronously as
      // part of `emit`, before the async shutdown body even runs its first await. A
      // repeat SIGTERM arriving during the shutdown grace window must still be caught.
      expect(process.listenerCount("SIGTERM")).toBe(afterStartCount);

      await server.stop();
      expect(exitSpy).toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
    }
    expect(process.listenerCount("SIGTERM")).toBe(beforeStartCount);
  });

  it("starts with a clear warning when gh is missing from PATH", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    const emptyBinDir = join(root, "empty-bin");
    await mkdir(repoDir, { recursive: true });
    await mkdir(emptyBinDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const savedPath = process.env.PATH;
    const warnings: string[] = [];
    process.env.PATH = emptyBinDir;
    _resetGhPathCacheForTests();
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: (message) => warnings.push(message),
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/info`);
      expect(response.status).toBe(200);
      expect(warnings).toContain(
        "gh not found on PATH; GitHub automation disabled until gh is available",
      );
    } finally {
      process.env.PATH = savedPath;
      _resetGhPathCacheForTests();
      await server.stop();
    }
  });

  it("includes completed sessions only when GET /sessions opts in", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalList = SessionService.prototype.list;
    const calls: Array<Parameters<SessionService["list"]>[0]> = [];
    SessionService.prototype.list = async function mockList(options = {}) {
      calls.push(options);
      return [
        {
          lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
          id: "demo-done",
          project: "demo",
          agent: "claude",
          branch: "demo-done",
          worktree: true,
          worktreePath: join(worktreeDir, "demo", "demo-done"),
          tmuxSession: "demo-done",
          status: "completed",
          state: "stopped",
          runtimeAlive: false,
          workspaceExists: false,
          createdAt: "2026-04-15T00:00:00.000Z",
          updatedAt: "2026-04-15T00:00:00.000Z",
          lastActivityAt: "2026-04-15T00:00:00.000Z",
          services: [],
          sidecars: [],
        },
      ];
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const defaultResponse = await fetch(`http://127.0.0.1:${port}/sessions`);
      expect(defaultResponse.status).toBe(200);
      await expect(defaultResponse.json()).resolves.toMatchObject([{ id: "demo-done" }]);

      const completedResponse = await fetch(`http://127.0.0.1:${port}/sessions?includeCompleted=1`);
      expect(completedResponse.status).toBe(200);
      await expect(completedResponse.json()).resolves.toMatchObject([
        { id: "demo-done", status: "completed" },
      ]);

      const dashboardResponse = await fetch(`http://127.0.0.1:${port}/sessions?view=dashboard`);
      expect(dashboardResponse.status).toBe(200);
      await expect(dashboardResponse.json()).resolves.toMatchObject([{ id: "demo-done" }]);

      const query = new URLSearchParams({ includeCompleted: "1" });
      query.append("link", "BOARD-TASK=https://example.com/task?a=b");
      query.append("link", "board-role");
      const filteredResponse = await fetch(`http://127.0.0.1:${port}/sessions?${query}`);
      expect(filteredResponse.status).toBe(200);
      expect(await filteredResponse.json()).toMatchObject([{ id: "demo-done" }]);
      for (const invalid of ["board-role=reviewer", "=https://example.com/role", "board-role="]) {
        const invalidResponse = await fetch(
          `http://127.0.0.1:${port}/sessions?${new URLSearchParams({ link: invalid })}`,
        );
        expect(invalidResponse.status).toBe(400);
      }
      await expect(createSourceWorkbench(server).listSessions()).resolves.toMatchObject([
        { id: "demo-done" },
      ]);
    } finally {
      SessionService.prototype.list = originalList;
      await server.stop();
    }

    expect(calls).toEqual([
      {
        includeCompleted: false,
        view: "full",
        links: [],
        signal: expect.any(AbortSignal),
        refuseSupersededRecovery: true,
      },
      {
        includeCompleted: true,
        view: "full",
        links: [],
        signal: expect.any(AbortSignal),
        refuseSupersededRecovery: true,
      },
      {
        includeCompleted: false,
        view: "dashboard",
        links: [],
        signal: expect.any(AbortSignal),
        refuseSupersededRecovery: true,
      },
      {
        includeCompleted: true,
        view: "full",
        links: [
          { label: "board-task", url: "https://example.com/task?a=b" },
          { label: "board-role" },
        ],
        signal: expect.any(AbortSignal),
        refuseSupersededRecovery: true,
      },
      { includeCompleted: true, view: "dashboard" },
    ]);
  });

  it("GET /sessions/:id still carries the artifact manifest while GET /sessions does not", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const session: SessionRecord = {
      id: "demo-artifact",
      project: "demo",
      agent: "claude",
      prompt: "ship it",
      branch: "demo-artifact",
      worktree: true,
      worktreePath: join(worktreeDir, "demo", "demo-artifact"),
      tmuxSession: "demo-artifact",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-04-15T00:00:00.000Z",
      updatedAt: "2026-04-15T00:00:00.000Z",
    };
    writeSession(dataDir, session);
    const artifactsDir = sessionArtifactsDir(dataDir, session.id);
    await mkdir(artifactsDir, { recursive: true });
    await writeFile(join(artifactsDir, "shot.png"), "fake-png", "utf8");

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const listResponse = await fetch(`http://127.0.0.1:${port}/sessions`);
      const listed = (await listResponse.json()) as Array<Record<string, unknown>>;
      const listedSession = listed.find((entry) => entry["id"] === "demo-artifact");
      expect(listedSession).not.toHaveProperty("artifacts");
      expect(listedSession).not.toHaveProperty("prompt");
      expect(listedSession).not.toHaveProperty("launchCommand");

      const detailResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-artifact`);
      const detail = (await detailResponse.json()) as { artifacts: Array<{ name: string }> };
      expect(detail.artifacts.map((artifact) => artifact.name)).toContain("shot.png");
    } finally {
      await server.stop();
    }
  });

  it("serves compact JSON with a content-length instead of a pretty-printed body", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/info`);
      const body = await response.text();

      expect(response.status).toBe(200);
      // The listing payloads run to megabytes; the 2-space indent was ~10% of
      // every one of them, re-serialized on each poll.
      expect(body).not.toMatch(/\n\s+"/);
      expect(JSON.parse(body)).toMatchObject({ version: expect.any(String) });
      expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
    } finally {
      await server.stop();
    }
  });
  it("forwards clearPort to sidecar start", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalStartSidecar = SessionService.prototype.startSidecar;
    let clearPort: number | undefined;
    SessionService.prototype.startSidecar = async function mockStartSidecar(
      _sessionId,
      _sidecarName,
      request,
    ) {
      clearPort = request?.clearPort;
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "",
        status: "running",
        state: "waiting",
        runtimeAlive: true,
        workspaceExists: true,
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        lastActivityAt: "2026-04-15T00:00:00.000Z",
        artifacts: [],
        services: [],
        sidecars: [{ name: "dev", alive: true, ports: [], tmuxSession: "demo-1--dev" }],
      } satisfies SessionView;
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/sidecars/dev/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clearPort: 3000 }),
      });
      expect(response.status).toBe(200);
      expect(clearPort).toBe(3000);
    } finally {
      SessionService.prototype.startSidecar = originalStartSidecar;
      await server.stop();
    }
  });

  it("returns structured conflict JSON for busy sidecar ports", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalStartSidecar = SessionService.prototype.startSidecar;
    SessionService.prototype.startSidecar = async function mockStartSidecar() {
      throw new SidecarPortConflictError("dev", [
        {
          portId: "http",
          env: "SPUR_RESERVED_PORT_DEV",
          port: 3000,
          owner: "external",
          holder: { pid: 4242, cwd: "/tmp/foo" },
          clearable: false,
        },
      ]);
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/sidecars/dev/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: "sidecar_port_busy",
        sidecarName: "dev",
        candidates: [
          {
            portId: "http",
            env: "SPUR_RESERVED_PORT_DEV",
            port: 3000,
            owner: "external",
            holder: { pid: 4242, cwd: "/tmp/foo" },
            clearable: false,
          },
        ],
      });
    } finally {
      SessionService.prototype.startSidecar = originalStartSidecar;
      await server.stop();
    }
  });

  it("answers 503 when the services run route refuses on an unresponsive tmux probe", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalRunService = SessionService.prototype.runService;
    SessionService.prototype.runService = async function mockRunService() {
      throw new SidecarProbeUnresponsiveError("Service web tmux state is unreadable");
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/services/web/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(503);
    } finally {
      SessionService.prototype.runService = originalRunService;
      await server.stop();
    }
  });

  // 503, not the 500 catch-all: the refusal is "could not determine, retry".
  it("answers 503 when the sidecar start refuses on an unresponsive tmux probe", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalStartSidecar = SessionService.prototype.startSidecar;
    SessionService.prototype.startSidecar = async function mockStartSidecar() {
      throw new SidecarProbeUnresponsiveError("Sidecar dev tmux state is unreadable");
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/sidecars/dev/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(503);
    } finally {
      SessionService.prototype.startSidecar = originalStartSidecar;
      await server.stop();
    }
  });

  it("passes the sidecarStop outcome through the stop route's 200 body alongside id and sidecars", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalStopSidecar = SessionService.prototype.stopSidecar;
    SessionService.prototype.stopSidecar = async function mockStopSidecar() {
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "",
        status: "running",
        state: "waiting",
        runtimeAlive: true,
        workspaceExists: true,
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        lastActivityAt: "2026-04-15T00:00:00.000Z",
        artifacts: [],
        services: [],
        sidecars: [{ name: "dev", alive: false, ports: [], tmuxSession: "demo-1--dev" }],
        sidecarStop: { outcome: "partial", survivors: [777] },
      } satisfies SidecarStopView;
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/sidecars/dev/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as SidecarStopView;
      expect(body.id).toBe("demo-1");
      expect(body.sidecars).toEqual([
        { name: "dev", alive: false, ports: [], tmuxSession: "demo-1--dev" },
      ]);
      expect(body.sidecarStop).toEqual({ outcome: "partial", survivors: [777] });
    } finally {
      SessionService.prototype.stopSidecar = originalStopSidecar;
      await server.stop();
    }
  });

  it("returns the Shepherd session alone unless reportDisposition is requested", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalSpawnShepherd = SessionService.prototype.spawnShepherd;
    const prompts: Array<string | undefined> = [];
    SessionService.prototype.spawnShepherd = async function mockSpawnShepherd(request = {}) {
      prompts.push(request.prompt);
      return {
        disposition: "reused" as const,
        session: { id: "shp-1", project: "spur-shepherd" } as never,
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const legacy = await fetch(`http://127.0.0.1:${port}/shepherd/spawn`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "check health" }),
      });
      expect(legacy.status).toBe(201);
      await expect(legacy.json()).resolves.toEqual({ id: "shp-1", project: "spur-shepherd" });

      const reported = await fetch(`http://127.0.0.1:${port}/shepherd/spawn`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "diagnose", reportDisposition: true }),
      });
      expect(reported.status).toBe(201);
      await expect(reported.json()).resolves.toEqual({
        disposition: "reused",
        session: { id: "shp-1", project: "spur-shepherd" },
      });
      expect(prompts).toEqual(["check health", "diagnose"]);
    } finally {
      SessionService.prototype.spawnShepherd = originalSpawnShepherd;
      await server.stop();
    }
  });

  it("returns structured conflict JSON when complete needs a pull request action", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalComplete = SessionService.prototype.complete;
    const requests: unknown[] = [];
    SessionService.prototype.complete = async function mockComplete(_sessionId, request) {
      requests.push(request);
      throw new OpenPrActionRequiredError("demo-1", {
        number: 42,
        title: "Fix checkout",
        url: "https://github.com/acme/api/pull/42",
      });
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: "open_pr_action_required",
        sessionId: "demo-1",
        pr: {
          number: 42,
          title: "Fix checkout",
          url: "https://github.com/acme/api/pull/42",
        },
      });

      const retry = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prAction: "leave_open" }),
      });
      expect(retry.status).toBe(409);
      expect(requests).toEqual([{}, { prAction: "leave_open" }]);
    } finally {
      SessionService.prototype.complete = originalComplete;
      await server.stop();
    }
  });

  it("returns structured conflict JSON when restore is not possible", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalRestore = SessionService.prototype.restore;
    SessionService.prototype.restore = async function mockRestore(_sessionId) {
      throw new SessionNotRestorableError("demo-1", "Session demo-1 is not restorable", [
        "force_kill",
        "respawn",
      ]);
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/restore`, {
        method: "POST",
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: "session_not_restorable",
        sessionId: "demo-1",
        reason: "Session demo-1 is not restorable",
        availableActions: ["force_kill", "respawn"],
      });
    } finally {
      SessionService.prototype.restore = originalRestore;
      await server.stop();
    }
  });

  it("routes POST /sessions/:id/reopen and forwards a refusal as 409", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalReopen = SessionService.prototype.reopen;
    const calls: string[] = [];
    SessionService.prototype.reopen = async function mockReopen(sessionId) {
      calls.push(sessionId);
      if (sessionId === "demo-1") {
        throw new SessionNotReopenableError(
          "Session demo-1 is running, not completed — use restore or respawn",
        );
      }
      return { id: sessionId, status: "running" } as SessionView;
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const refused = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/reopen`, {
        method: "POST",
      });
      expect(refused.status).toBe(409);
      await expect(refused.json()).resolves.toEqual({
        error: "Session demo-1 is running, not completed — use restore or respawn",
      });

      const accepted = await fetch(`http://127.0.0.1:${port}/sessions/demo-2/reopen`, {
        method: "POST",
      });
      expect(accepted.status).toBe(200);
      await expect(accepted.json()).resolves.toEqual({ id: "demo-2", status: "running" });
      expect(calls).toEqual(["demo-1", "demo-2"]);
    } finally {
      SessionService.prototype.reopen = originalReopen;
      await server.stop();
    }
  });

  it("returns 409 when sending to a rate-limited session with queue: false", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    seedSendTarget(dataDir, repoDir);

    const send = vi.spyOn(SessionService.prototype, "send").mockImplementation(async () => {
      throw new SessionRateLimitedError("Session demo-1 is rate limited", "demo-1");
    });

    const { server, port } = await startOnFreePort(
      (_port, configPath) =>
        startServer(configPath, { info: () => undefined, warn: () => undefined }),
      async (port) => {
        const configPath = join(root, "spur.yaml");
        await writeFile(
          configPath,
          [
            "server:",
            "  host: 127.0.0.1",
            `  port: ${port}`,
            `tmux: {socketName: ${basename(root)}}`,
            `dataDir: ${dataDir}`,
            `worktreeDir: ${worktreeDir}`,
            "projects:",
            "  demo:",
            `    path: ${repoDir}`,
          ].join("\n"),
          "utf8",
        );
        return configPath;
      },
    );

    const postSend = (sessionId: string) =>
      fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "hi", queue: false }),
      });
    try {
      const missing = await postSend("demo-missing");
      expect(missing.status).toBe(404);
      await expect(missing.json()).resolves.toMatchObject({
        error: "Session not found: demo-missing",
      });
      expect(send).not.toHaveBeenCalled();

      const response = await postSend("demo-1");
      expect(response.status).toBe(409);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      send.mockRestore();
      await server.stop();
    }
  });

  it("routes a failed prompt's retry and dismiss to the service, and a missing one to 409", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });

    const original = SessionService.prototype.resolveSubmitFailure;
    const calls: Array<[string, string]> = [];
    SessionService.prototype.resolveSubmitFailure = async function mockResolve(sessionId, action) {
      calls.push([sessionId, action]);
      if (sessionId === "demo-2") {
        throw new LaunchPromptPendingError(`No failed prompt for ${sessionId}`);
      }
      return { id: sessionId } as never;
    };

    const { server, port } = await startOnFreePort(
      (_port, configPath) =>
        startServer(configPath, { info: () => undefined, warn: () => undefined }),
      async (port) => {
        const configPath = join(root, "spur.yaml");
        await writeFile(
          configPath,
          [
            "server:",
            "  host: 127.0.0.1",
            `  port: ${port}`,
            `tmux: {socketName: ${basename(root)}}`,
            `dataDir: ${dataDir}`,
            `worktreeDir: ${worktreeDir}`,
            "projects:",
            "  demo:",
            `    path: ${repoDir}`,
          ].join("\n"),
          "utf8",
        );
        return configPath;
      },
    );
    const post = (path: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    try {
      expect((await post("/sessions/demo-1/submit-failed/retry")).status).toBe(200);
      expect((await post("/sessions/demo-1/submit-failed/dismiss")).status).toBe(200);
      const missing = await post("/sessions/demo-2/submit-failed/retry");
      expect(missing.status).toBe(409);
      await expect(missing.json()).resolves.toEqual({ error: "No failed prompt for demo-2" });
      expect(calls).toEqual([
        ["demo-1", "retry"],
        ["demo-1", "dismiss"],
        ["demo-2", "retry"],
      ]);
    } finally {
      SessionService.prototype.resolveSubmitFailure = original;
      await server.stop();
    }
  });

  it("maps a send, flush, or answer refused by session status to 409 with the message", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    seedSendTarget(dataDir, repoDir);

    const originalSend = SessionService.prototype.send;
    const originalFlush = SessionService.prototype.flushQueuedMessage;
    const originalAnswer = SessionService.prototype.answerQuestion;
    SessionService.prototype.send = async function mockSend(sessionId, request) {
      if (request.message === "foreign") {
        throw new ForeignAgentProcessError(buildForeignAgentProcessMessage(sessionId, 4242));
      }
      throw new SessionStartingError(`Session is still starting: ${sessionId}`);
    };
    SessionService.prototype.flushQueuedMessage = async function mockFlush(sessionId) {
      throw new SessionEndedError(`Session has ended (killed): ${sessionId}`);
    };
    SessionService.prototype.answerQuestion = async function mockAnswer(sessionId) {
      throw new SessionEndedError(`Session has ended (completed): ${sessionId}`);
    };

    const { server, port } = await startOnFreePort(
      (_port, configPath) =>
        startServer(configPath, { info: () => undefined, warn: () => undefined }),
      async (port) => {
        const configPath = join(root, "spur.yaml");
        await writeFile(
          configPath,
          [
            "server:",
            "  host: 127.0.0.1",
            `  port: ${port}`,
            `tmux: {socketName: ${basename(root)}}`,
            `dataDir: ${dataDir}`,
            `worktreeDir: ${worktreeDir}`,
            "projects:",
            "  demo:",
            `    path: ${repoDir}`,
          ].join("\n"),
          "utf8",
        );
        return configPath;
      },
    );

    const post = (path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const starting = await post("/sessions/demo-1/send", {
        message: "hi",
        queue: false,
        interrupt: true,
      });
      expect(starting.status).toBe(409);
      await expect(starting.json()).resolves.toEqual({
        error: "Session is still starting: demo-1",
      });

      // The agent already runs outside its pane (a killed wrapper, status
      // still running): refused, nothing typed.
      const foreign = await post("/sessions/demo-1/send", {
        message: "foreign",
        queue: false,
        interrupt: true,
      });
      expect(foreign.status).toBe(409);
      await expect(foreign.json()).resolves.toEqual({
        error: buildForeignAgentProcessMessage("demo-1", 4242),
      });

      const ended = await post("/sessions/demo-1/queue/flush", { message: "hi" });
      expect(ended.status).toBe(409);
      await expect(ended.json()).resolves.toEqual({ error: "Session has ended (killed): demo-1" });

      const answered = await post("/sessions/demo-1/answer", { optionIndex: 0 });
      expect(answered.status).toBe(409);
      await expect(answered.json()).resolves.toEqual({
        error: "Session has ended (completed): demo-1",
      });
    } finally {
      SessionService.prototype.send = originalSend;
      SessionService.prototype.flushQueuedMessage = originalFlush;
      SessionService.prototype.answerQuestion = originalAnswer;
      await server.stop();
    }
  });

  it("routes /answer by body shape, maps request errors, and marks human sends", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    await mkdir(repoDir, { recursive: true });
    seedSendTarget(dataDir, repoDir);
    const originalSend = SessionService.prototype.send;
    const originalAnswer = SessionService.prototype.answerQuestion;
    const originalRequest = SessionService.prototype.answerRequest;
    const answers: unknown[] = [];
    const answerOrigins: unknown[] = [];
    const sendOptions: unknown[] = [];
    SessionService.prototype.send = async function mockSend(sessionId, _request, options) {
      sendOptions.push(options);
      throw new NativePromptActiveError(sessionId);
    };
    SessionService.prototype.answerQuestion = async function mockAnswer(_id, optionIndex) {
      answers.push({ native: optionIndex });
    };
    SessionService.prototype.answerRequest = async function mockRequest(
      _id,
      answer: RequestAnswer,
      origin,
    ) {
      answers.push(answer);
      answerOrigins.push(origin);
      if (answer.kind === "text")
        throw new RequestSupersededError("Question 2/2 is current", "index");
      if (answer.kind === "consent_decision")
        throw answer.challenge === "c-policy"
          ? new ConsentRejectedError("policy-unavailable", "policy read failed")
          : new ConsentRejectedError("decided", "Interface approval already decided");
    };
    const { server, port } = await startOnFreePort(
      (_port, configPath) =>
        startServer(configPath, { info: () => undefined, warn: () => undefined }),
      async (port) => {
        const configPath = join(root, "spur.yaml");
        await writeFile(
          configPath,
          [
            "server:",
            "  host: 127.0.0.1",
            `  port: ${port}`,
            `tmux: {socketName: ${basename(root)}}`,
            `dataDir: ${dataDir}`,
            `worktreeDir: ${join(root, "worktrees")}`,
            "projects:",
            "  demo:",
            `    path: ${repoDir}`,
          ].join("\n"),
          "utf8",
        );
        return configPath;
      },
    );
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    try {
      expect((await post("/sessions/demo-1/answer", { optionIndex: 1 })).status).toBe(200);
      expect(
        (
          await post(
            "/sessions/demo-1/answer",
            { requestId: "r1", questionIndex: 0, values: ["web", "cli"] },
            { "x-spur-origin": "ui" },
          )
        ).status,
      ).toBe(200);
      const stale = await post(
        "/sessions/demo-1/answer",
        { requestId: "r1", questionIndex: 0, text: "late" },
        { "x-spur-origin": "cli" },
      );
      expect(stale.status).toBe(409);
      await expect(stale.json()).resolves.toMatchObject({
        code: "request_superseded",
        reason: "index",
      });
      const mixed = await post("/sessions/demo-1/answer", { requestId: "r1", optionIndex: 0 });
      expect(mixed.status).toBe(400);
      const unindexed = await post("/sessions/demo-1/answer", { requestId: "r1", value: "x" });
      expect(unindexed.status).toBe(400);
      const decided = await post("/sessions/demo-1/answer", {
        challenge: "c-decided",
        decision: "approved",
      });
      expect(decided.status).toBe(409);
      await expect(decided.json()).resolves.toMatchObject({
        code: "request_superseded",
        reason: "decided",
      });
      const unavailable = await post("/sessions/demo-1/answer", {
        challenge: "c-policy",
        decision: "approved",
      });
      expect(unavailable.status).toBe(503);
      await expect(unavailable.json()).resolves.toMatchObject({
        code: "consent_policy_unavailable",
        reason: "policy-unavailable",
        error: expect.stringMatching(/retry/i),
      });
      expect(answers).toEqual([
        { native: 1 },
        { kind: "options", requestId: "r1", questionIndex: 0, values: ["web", "cli"] },
        { kind: "text", requestId: "r1", questionIndex: 0, text: "late" },
        { kind: "consent_decision", challenge: "c-decided", decision: "approved" },
        { kind: "consent_decision", challenge: "c-policy", decision: "approved" },
      ]);
      expect(answerOrigins).toEqual(["ui", undefined, undefined, undefined]);

      const human = await post(
        "/sessions/demo-1/send",
        { message: "hi" },
        { "x-spur-origin": "ui" },
      );
      expect(human.status).toBe(409);
      await expect(human.json()).resolves.toMatchObject({ code: "native_prompt_active" });
      await post(
        "/sessions/demo-1/send",
        { message: "hi" },
        { "x-spur-origin": "cli", "x-spur-caller-session": "demo-2" },
      );
      await post("/sessions/demo-1/send", { message: "hi" });
      expect(sendOptions).toEqual([{ human: true }, undefined, undefined]);
    } finally {
      SessionService.prototype.send = originalSend;
      SessionService.prototype.answerQuestion = originalAnswer;
      SessionService.prototype.answerRequest = originalRequest;
      await server.stop();
    }
  });

  it("maps queue remove/flush 404 (not queued) and 409 (delivery in flight), and 400 on an empty message", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalRemove = SessionService.prototype.removeQueuedMessage;
    const originalFlush = SessionService.prototype.flushQueuedMessage;
    SessionService.prototype.removeQueuedMessage = async function mockRemove(sessionId, message) {
      if (message === "not queued") {
        throw new SessionResourceNotFoundError(`Message not found in queue for ${sessionId}`);
      }
      throw new Error(`unexpected message: ${message}`);
    };
    SessionService.prototype.flushQueuedMessage = async function mockFlush(_sessionId, message) {
      if (message === "in flight") {
        throw new QueueDeliveryInFlightError("Delivery already in flight for demo-1");
      }
      throw new Error(`unexpected message: ${message}`);
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const notFound = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/queue/remove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "not queued" }),
      });
      expect(notFound.status).toBe(404);

      const inFlight = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/queue/flush`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "in flight" }),
      });
      expect(inFlight.status).toBe(409);

      const emptyMessage = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/queue/remove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "" }),
      });
      expect(emptyMessage.status).toBe(400);

      const missingMessage = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/queue/flush`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(missingMessage.status).toBe(400);
    } finally {
      SessionService.prototype.removeQueuedMessage = originalRemove;
      SessionService.prototype.flushQueuedMessage = originalFlush;
      await server.stop();
    }
  });

  it("forwards a trimmed message to queue remove/flush, so validation and lookup agree on normalization (PR #708 comment 3)", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalRemove = SessionService.prototype.removeQueuedMessage;
    const originalFlush = SessionService.prototype.flushQueuedMessage;
    const receivedRemove: string[] = [];
    const receivedFlush: string[] = [];
    SessionService.prototype.removeQueuedMessage = async function mockRemove(_sessionId, message) {
      receivedRemove.push(message);
      return { id: "demo-1" } as unknown as SessionView;
    };
    SessionService.prototype.flushQueuedMessage = async function mockFlush(_sessionId, message) {
      receivedFlush.push(message);
      return { id: "demo-1" } as unknown as SessionView;
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const remove = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/queue/remove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "  padded text  " }),
      });
      expect(remove.status).toBe(200);
      expect(receivedRemove).toEqual(["padded text"]);

      const flush = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/queue/flush`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "\tanother\n" }),
      });
      expect(flush.status).toBe(200);
      expect(receivedFlush).toEqual(["another"]);

      // Whitespace-only still counts as empty after trimming.
      const whitespaceOnly = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/queue/remove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "   " }),
      });
      expect(whitespaceOnly.status).toBe(400);
    } finally {
      SessionService.prototype.removeQueuedMessage = originalRemove;
      SessionService.prototype.flushQueuedMessage = originalFlush;
      await server.stop();
    }
  });

  it("never forwards a telegramOrigin from the POST /sessions body to spawn", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${join(root, "worktrees")}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalSpawn = SessionService.prototype.spawn;
    const spawnArgs: unknown[][] = [];
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      SessionService.prototype.spawn = async function mockSpawn(...args: unknown[]) {
        spawnArgs.push(args);
        throw new Error("stop after capture");
      };
      const { server: startedServer, port } = await startFixtureServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      });
      server = startedServer;

      await fetch(`http://127.0.0.1:${port}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project: "demo",
          telegramOrigin: { projectId: "demo", sourceId: "tg", chatId: 999 },
        }),
      });

      expect(spawnArgs).toHaveLength(1);
      // The HTTP route opts into queue receipts without forwarding source-only metadata.
      expect(spawnArgs[0]?.[1]).toEqual({ acceptQueued: true });
    } finally {
      SessionService.prototype.spawn = originalSpawn;
      await server?.stop();
    }
  });

  it("resource spawn queue HTTP: healthy foreground waits for its launched result", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${join(root, "data")}`,
        `worktreeDir: ${join(root, "worktrees")}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
    );
    const launched = { id: "demo-1", status: "running" } as SessionView;
    let resolveLaunch!: (session: SessionView) => void;
    const launch = new Promise<SessionView>((resolve) => {
      resolveLaunch = resolve;
    });
    const spawnSpy = vi.spyOn(SessionService.prototype, "spawn").mockReturnValue(launch);
    const backgroundSpy = vi.spyOn(SessionService.prototype, "spawnInBackground");
    let server: StartedServer | undefined;
    try {
      const { server: startedServer, port } = await startFixtureServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      });
      server = startedServer;
      let acknowledged = false;
      const response = fetch(`http://127.0.0.1:${port}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: "demo", prompt: "hello" }),
        signal: AbortSignal.timeout(3_000),
      }).then((result) => {
        acknowledged = true;
        return result;
      });
      await vi.waitFor(() => expect(spawnSpy).toHaveBeenCalledOnce());
      expect(spawnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ project: "demo", prompt: "hello" }),
        { acceptQueued: true },
      );
      expect(acknowledged).toBe(false);
      expect(backgroundSpy).not.toHaveBeenCalled();
      resolveLaunch(launched);
      const result = await response;
      expect(result.status).toBe(201);
      expect(await result.json()).toMatchObject(launched);
    } finally {
      resolveLaunch(launched);
      spawnSpy.mockRestore();
      backgroundSpy.mockRestore();
      await server?.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resource spawn queue HTTP: routes POST /sessions/background to background spawn", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const spawnInBackground = SessionService.prototype.spawnInBackground;
    SessionService.prototype.spawnInBackground = async function mockSpawnInBackground() {
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "",
        status: "spawning",
        state: "working",
        runtimeAlive: false,
        workspaceExists: false,
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        lastActivityAt: "2026-04-15T00:00:00.000Z",
        artifacts: [],
        services: [],
        sidecars: [],
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/background`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: "demo", prompt: "ship it" }),
      });
      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toMatchObject({
        id: "demo-1",
        status: "spawning",
      });
    } finally {
      SessionService.prototype.spawnInBackground = spawnInBackground;
      await server.stop();
    }
  });

  it("maps a background spawn batch conflict to 409 with code and sessionId", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const spawnInBackground = SessionService.prototype.spawnInBackground;
    SessionService.prototype.spawnInBackground = async function mockSpawnInBackground() {
      throw new SpawnBatchConflictError("spawn_committed", "demo-3");
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/background`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: "demo", prompt: "ship it" }),
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: "spawn_committed",
        sessionId: "demo-3",
        error:
          "Session demo-3 was already created from this submission; submit again to start another session",
      });
    } finally {
      SessionService.prototype.spawnInBackground = spawnInBackground;
      await server.stop();
    }
  });

  it.each([
    ["/sessions", "foreground"],
    ["/sessions/background", "background"],
  ] as const)(
    "idempotency HTTP at %s: 201 replayed, 409 idempotency_key_conflict, 400 invalid key",
    async (route, delivery) => {
      const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
      const repoDir = join(root, "repo");
      await mkdir(repoDir, { recursive: true });
      const configPath = join(root, "spur.yaml");
      await writeFile(
        configPath,
        [
          "server:",
          "  host: 127.0.0.1",
          `dataDir: ${join(root, "data")}`,
          `worktreeDir: ${join(root, "worktrees")}`,
          "projects:",
          "  demo:",
          `    path: ${repoDir}`,
        ].join("\n"),
        "utf8",
      );
      const spawnFromRequest = vi
        .spyOn(SessionService.prototype, "spawnFromRequest")
        .mockResolvedValueOnce({ id: "demo-1", replayed: true } as SpawnSessionResponse)
        .mockRejectedValueOnce(new IdempotencyKeyConflictError("different request", "demo-1"))
        .mockRejectedValueOnce(new InvalidIdempotencyKeyError("bad key"));
      const { server, port } = await startFixtureServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      });
      try {
        const post = () =>
          fetch(`http://127.0.0.1:${port}${route}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ project: "demo", prompt: "ship it", idempotencyKey: "k" }),
          });
        const replayed = await post();
        expect(replayed.status).toBe(201);
        await expect(replayed.json()).resolves.toMatchObject({ id: "demo-1", replayed: true });
        const conflict = await post();
        expect(conflict.status).toBe(409);
        await expect(conflict.json()).resolves.toEqual({
          code: "idempotency_key_conflict",
          sessionId: "demo-1",
          error: "different request",
        });
        expect((await post()).status).toBe(400);
        expect(spawnFromRequest).toHaveBeenCalledTimes(3);
        expect(spawnFromRequest).toHaveBeenCalledWith(
          expect.objectContaining({ project: "demo", idempotencyKey: "k" }),
          delivery,
        );
      } finally {
        spawnFromRequest.mockRestore();
        await server.stop();
      }
    },
  );

  it("routes backlog list through the session service", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const listAvailableBacklog = SessionService.prototype.listAvailableBacklog;
    SessionService.prototype.listAvailableBacklog = function mockListAvailableBacklog() {
      return [
        {
          provider: "jira",
          projectId: "demo",
          backlogId: "features",
          externalId: "10001",
          key: "WEB-17",
          title: "Fix checkout",
          url: "https://jira.example.com/browse/WEB-17",
          fetchedAt: "2026-06-16T12:00:00.000Z",
          position: 0,
        },
      ];
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const availableResponse = await fetch(`http://127.0.0.1:${port}/backlog/available`);
      expect(availableResponse.status).toBe(200);
      await expect(availableResponse.json()).resolves.toMatchObject([{ key: "WEB-17" }]);
    } finally {
      SessionService.prototype.listAvailableBacklog = listAvailableBacklog;
      await server.stop();
    }
  });

  it("keeps explicitly linked Jira issues out of opted-in backlogs after archive and restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-jira-backlog-"));
    const configPath = join(root, "spur.yaml");
    const dataDir = join(root, "data");
    const repoDir = join(root, "repo");
    const fetchedAt = "2026-06-16T12:00:00.000Z";
    await mkdir(repoDir);
    await writeFile(
      configPath,
      `server: {host: 127.0.0.1}
dataDir: ${dataDir}
worktreeDir: ${join(root, "worktrees")}
projects:
  demo:
    path: ${repoDir}
    sources:
      jira: {type: jira, baseUrl: "https://jira.example.com", email: "bot@example.com", token: "fixture"}
    backlog:
      retained: {source: jira, query: "ORDER BY Rank ASC", hideLinkedTasksAfterClose: true}
      default: {source: jira, query: "ORDER BY Rank ASC"}
  other:
    path: ${repoDir}
`,
    );
    const url = (key: string) => `https://jira.example.com/browse/${key}`;
    const item = (key: string, position: number, backlogId = "retained"): AvailableBacklogItem => ({
      provider: "jira",
      projectId: "demo",
      backlogId,
      externalId: key,
      key,
      title: key,
      url: url(key),
      fetchedAt,
      position,
    });
    const ranked = [
      "WEB-B",
      "WEB-PORT",
      "WEB-PROMPT",
      "WEB-A",
      "WEB-FAILED",
      "WEB-C",
      "WEB-RUNNING",
      "WEB-OTHER",
      "WEB-LABEL",
      "WEB-LEGACY",
      "WEB-ERROR",
      "WEB-SPAWNING",
      "WEB-CASE",
      "WEB-HOST",
      "WEB-UNLINK",
    ].map((key, position) => item(key, position));
    const siblingItem = item("WEB-A", 0, "default");
    replaceAvailableBacklogItems(dataDir, "demo", "default", [siblingItem]);
    const makeSession = (id: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
      id,
      project: "demo",
      agent: "claude",
      prompt: "Work",
      branch: "main",
      worktree: false,
      worktreePath: repoDir,
      tmuxSession: id,
      launchCommand: "claude",
      status: "stopped",
      createdAt: fetchedAt,
      updatedAt: fetchedAt,
      ...overrides,
    });
    const tracker = (link: string) => ({ links: [{ label: "tracker", url: link }] });
    const anchor = makeSession("demo-anchor", {
      status: "completed",
      terminalSlotsCaptured: true,
      slots: tracker(url("WEB-A")),
    });
    const sibling = makeSession("demo-sibling", {
      workspaceId: anchor.id,
      terminalSlotsCaptured: true,
    });
    const legacy = makeSession("demo-legacy");
    const unlink = makeSession("demo-unlink", { slots: tracker(url("WEB-UNLINK")) });
    const otherTask = makeSession("other-task", {
      project: "other",
      slots: tracker(url("WEB-OTHER")),
    });
    const spawning = makeSession("demo-spawning", {
      status: "spawning",
      slots: tracker(url("WEB-SPAWNING")),
    });
    const siblingSlots = {
      links: [{ label: "jira", url: "http://JIRA.EXAMPLE.COM:80/browse/WEB-B/?x=1#top" }],
    };
    const gc = createGcDeps(loadConfig(configPath));
    const logger = { info: () => undefined, warn: () => undefined };
    let fixture: Awaited<ReturnType<typeof startFixtureServer>> | undefined;
    const available = async (port: number) => {
      const response = await fetch(`http://127.0.0.1:${port}/backlog/available`);
      expect(response.status).toBe(200);
      return response.json();
    };
    const remainingKeys = [
      "WEB-PORT",
      "WEB-PROMPT",
      "WEB-FAILED",
      "WEB-C",
      "WEB-OTHER",
      "WEB-LABEL",
      "WEB-SPAWNING",
      "WEB-CASE",
      "WEB-HOST",
      "WEB-UNLINK",
    ];
    try {
      fixture = await startFixtureServer(configPath, logger);
      const liveTrap = join(dataDir, "sessions", "demo", "unreadable.json");
      const archiveTrap = join(dataDir, "sessions-archive", "demo", "unreadable.json");
      await mkdir(liveTrap, { recursive: true });
      await mkdir(archiveTrap, { recursive: true });
      expect(await available(fixture.port)).toEqual([siblingItem]);
      await rm(liveTrap, { recursive: true });
      await rm(archiveTrap, { recursive: true });
      replaceAvailableBacklogItems(dataDir, "demo", "retained", [...ranked].reverse());
      expect(await available(fixture.port)).toEqual([...ranked, siblingItem]);
      for (const session of [
        anchor,
        sibling,
        legacy,
        unlink,
        makeSession("demo-running", {
          status: "running",
          slots: tracker(url("WEB-RUNNING")),
        }),
        makeSession("demo-error", { status: "errored", slots: tracker(url("WEB-ERROR")) }),
        spawning,
        makeSession("demo-failed", {
          status: "errored",
          launchCommand: "",
          slots: tracker(url("WEB-FAILED")),
        }),
        makeSession("demo-prompt", {
          stopReason: "stale_timeout",
          prompt: `${"Task context ".repeat(90)}Fix ${url("WEB-PROMPT")}`,
        }),
        makeSession("demo-label", { slots: { links: [{ label: "docs", url: url("WEB-LABEL") }] } }),
        makeSession("demo-different-urls", {
          slots: {
            links: [
              { label: "jira", url: "https://jira.example.com:8443/browse/WEB-PORT" },
              { label: "jira", url: "https://jira.example.com/browse/web-case" },
              { label: "jira", url: "https://other.example.com/browse/WEB-HOST" },
            ],
          },
        }),
        otherTask,
      ]) {
        writeSession(dataDir, session);
      }
      writeWorkspaceState(dataDir, anchor.id, { slots: siblingSlots });
      writeWorkspaceState(dataDir, legacy.id, { slots: tracker(url("WEB-LEGACY")) });
      writeWorkspaceState(dataDir, otherTask.id, { slots: tracker(url("WEB-C")) });
      expect(await available(fixture.port)).toEqual([
        ...ranked.filter(({ key }) => remainingKeys.includes(key) && key !== "WEB-UNLINK"),
        siblingItem,
      ]);
      const scoped = await fetch(`http://127.0.0.1:${fixture.port}/backlog/available?project=demo`);
      expect(scoped.status).toBe(200);
      const scopedItems = (await scoped.json()) as AvailableBacklogItem[];
      expect(scopedItems.some(({ key }) => key === "WEB-PROMPT")).toBe(false);
      expect(scopedItems.some(({ key }) => key === "WEB-LABEL")).toBe(true);
      writeWorkspaceState(dataDir, unlink.id, {});
      archiveSessions(dataDir, [legacy]);
      const remaining = [...ranked.filter(({ key }) => remainingKeys.includes(key)), siblingItem];
      expect(await available(fixture.port)).toEqual(remaining);
      expect(gc.archiveGroup([anchor, sibling, otherTask, unlink]).archivedIds).toEqual([
        anchor.id,
        sibling.id,
        otherTask.id,
        unlink.id,
      ]);
      expect(readArchivedSession(dataDir, anchor.id)?.slots).toEqual(anchor.slots);
      expect(readArchivedSession(dataDir, sibling.id)).toMatchObject({
        terminalSlotsCaptured: true,
        slots: siblingSlots,
      });
      expect(readArchivedSession(dataDir, otherTask.id)?.slots).toEqual(otherTask.slots);
      expect(readArchivedSession(dataDir, unlink.id)?.terminalSlotsCaptured).toBe(true);
      expect(readArchivedSession(dataDir, unlink.id)?.slots).toBeUndefined();
      writeSession(dataDir, { ...spawning, status: "errored", launchCommand: "" });
      deleteWorkspaceState(dataDir, anchor.id);
      deleteWorkspaceState(dataDir, unlink.id);
      await fixture.server.stop();
      fixture = undefined;
      fixture = await startFixtureServer(configPath, logger);
      expect(await available(fixture.port)).toEqual(remaining);
      expect(readAvailableBacklogItems(dataDir, "demo", "retained")).toEqual(ranked);
    } finally {
      await fixture?.server.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("routes recurring wake scheduling and cancellation", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const scheduleWake = SessionService.prototype.scheduleWake;
    const cancelWake = SessionService.prototype.cancelWake;
    const scheduleRequests: unknown[] = [];
    SessionService.prototype.scheduleWake = async function mockScheduleWake(_sessionId, request) {
      scheduleRequests.push(request);
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "",
        status: "running",
        state: "waiting",
        runtimeAlive: true,
        workspaceExists: true,
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        lastActivityAt: "2026-04-15T00:00:00.000Z",
        intervalWake: {
          nextDueAt: "2026-04-15T00:10:00.000Z",
          intervalMs: 600_000,
          message: "Check CI",
          stopCondition: "CI is green",
        },
        dailyWake: {
          dailyAt: ["09:30"],
          nextDueAt: "2026-04-15T09:30:00.000Z",
          message: "Check morning state",
          stopCondition: "Morning check done",
        },
        artifacts: [],
        services: [],
        sidecars: [],
      };
    };
    SessionService.prototype.cancelWake = async function mockCancelWake() {
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "",
        status: "running",
        state: "waiting",
        runtimeAlive: true,
        workspaceExists: true,
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        lastActivityAt: "2026-04-15T00:00:00.000Z",
        artifacts: [],
        services: [],
        sidecars: [],
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const scheduleResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          intervalMs: 600_000,
          stopCondition: "CI is green",
          message: "Check CI",
          dispatchClaimId: "echoed-read-only-claim",
        }),
      });
      expect(scheduleResponse.status).toBe(200);
      await expect(scheduleResponse.json()).resolves.toMatchObject({
        id: "demo-1",
        intervalWake: {
          intervalMs: 600_000,
          stopCondition: "CI is green",
        },
      });
      expect(scheduleRequests).toEqual([
        {
          intervalMs: 600_000,
          stopCondition: "CI is green",
          message: "Check CI",
        },
      ]);

      const dailyResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dailyAt: ["09:30"],
          stopCondition: "Morning check done",
          message: "Check morning state",
        }),
      });
      expect(dailyResponse.status).toBe(200);
      await expect(dailyResponse.json()).resolves.toMatchObject({
        id: "demo-1",
        dailyWake: {
          dailyAt: ["09:30"],
          stopCondition: "Morning check done",
        },
      });
      expect(scheduleRequests.at(-1)).toEqual({
        dailyAt: ["09:30"],
        stopCondition: "Morning check done",
        message: "Check morning state",
      });

      const cancelResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/wake/cancel`, {
        method: "POST",
      });
      expect(cancelResponse.status).toBe(200);
      await expect(cancelResponse.json()).resolves.not.toHaveProperty("intervalWake");
    } finally {
      SessionService.prototype.scheduleWake = scheduleWake;
      SessionService.prototype.cancelWake = cancelWake;
      await server.stop();
    }
  });

  it("routes source poll-enable and returns 404 for an unknown session", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const enableSourcePoll = SessionService.prototype.enableSourcePoll;
    SessionService.prototype.enableSourcePoll = async function mockEnableSourcePoll(sessionId) {
      if (sessionId === "unknown-session") {
        throw new SessionResourceNotFoundError(`Session not found: ${sessionId}`);
      }
      return {
        ok: true,
        sessionId,
        projectId: "demo",
        cleared: [{ sourceId: "pr-watch", prNumber: 42 }],
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/source-poll-enable`, {
        method: "POST",
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        ok: true,
        sessionId: "demo-1",
        projectId: "demo",
        cleared: [{ sourceId: "pr-watch", prNumber: 42 }],
      });

      const missingResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/unknown-session/source-poll-enable`,
        { method: "POST" },
      );
      expect(missingResponse.status).toBe(404);
    } finally {
      SessionService.prototype.enableSourcePoll = enableSourcePoll;
      await server.stop();
    }
  });

  it("routes targeted wake message updates and rejects invalid update bodies", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const updateWakeMessage = SessionService.prototype.updateWakeMessage;
    const updateRequests: unknown[] = [];
    SessionService.prototype.updateWakeMessage = async function mockUpdateWakeMessage(
      _sessionId,
      request,
    ) {
      updateRequests.push(request);
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "",
        status: "running",
        state: "waiting",
        runtimeAlive: true,
        workspaceExists: true,
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        lastActivityAt: "2026-04-15T00:00:00.000Z",
        intervalWake: {
          nextDueAt: "2026-04-15T00:10:00.000Z",
          intervalMs: 600_000,
          message: "Updated CI",
          stopCondition: "CI is green",
        },
        artifacts: [],
        services: [],
        sidecars: [],
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const updateResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: "interval",
          message: "Updated CI",
          dispatchClaimId: "echoed-read-only-claim",
        }),
      });
      expect(updateResponse.status).toBe(200);
      await expect(updateResponse.json()).resolves.toMatchObject({
        intervalWake: { message: "Updated CI" },
      });
      expect(updateRequests).toEqual([{ target: "interval", message: "Updated CI" }]);

      const blankResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "interval", message: "   " }),
      });
      expect(blankResponse.status).toBe(400);
      await expect(blankResponse.json()).resolves.toEqual({
        error: "message must be a non-empty string",
      });

      const mixedResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "interval", message: "Updated CI", intervalMs: 600_000 }),
      });
      expect(mixedResponse.status).toBe(400);
      await expect(mixedResponse.json()).resolves.toEqual({
        error: "intervalMs cannot be combined with target",
      });
    } finally {
      SessionService.prototype.updateWakeMessage = updateWakeMessage;
      await server.stop();
    }
  });

  it("routes targeted wake dispatch and rejects invalid dispatch bodies", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const dispatchWake = SessionService.prototype.dispatchWake;
    const dispatchRequests: unknown[] = [];
    SessionService.prototype.dispatchWake = async function mockDispatchWake(_sessionId, request) {
      dispatchRequests.push(request);
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "",
        status: "running",
        state: "waiting",
        runtimeAlive: true,
        workspaceExists: true,
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        lastActivityAt: "2026-04-15T00:00:00.000Z",
        intervalWake: {
          nextDueAt: "2026-04-15T00:20:00.000Z",
          intervalMs: 600_000,
          message: "Updated CI",
          stopCondition: "CI is green",
        },
        artifacts: [],
        services: [],
        sidecars: [],
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const dispatchResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: "interval",
          dispatch: true,
          dispatchClaimId: "echoed-read-only-claim",
        }),
      });
      expect(dispatchResponse.status).toBe(200);
      expect(dispatchRequests).toEqual([{ target: "interval", dispatch: true }]);

      const mixedResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "interval", dispatch: true, message: "Updated CI" }),
      });
      expect(mixedResponse.status).toBe(400);
      await expect(mixedResponse.json()).resolves.toEqual({
        error: "message cannot be combined with dispatch",
      });
    } finally {
      SessionService.prototype.dispatchWake = dispatchWake;
      await server.stop();
    }
  });

  it("routes POST /sessions/:id/complete by default, desk scope, and invalid scope", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const view: SessionView = {
      lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
      id: "demo-1",
      project: "demo",
      agent: "claude",
      prompt: "ship it",
      branch: "demo-1",
      worktree: true,
      worktreePath: join(worktreeDir, "demo", "demo-1"),
      tmuxSession: "demo-1",
      launchCommand: "",
      status: "completed",
      state: "stopped",
      runtimeAlive: false,
      workspaceExists: false,
      createdAt: "2026-04-15T00:00:00.000Z",
      updatedAt: "2026-04-15T00:00:00.000Z",
      lastActivityAt: "2026-04-15T00:00:00.000Z",
      artifacts: [],
      services: [],
      sidecars: [],
    };
    const originalComplete = SessionService.prototype.complete;
    const originalCompleteDesk = SessionService.prototype.completeDesk;
    const calls: string[] = [];
    SessionService.prototype.complete = async function mockComplete(sessionId: string) {
      calls.push(`session:${sessionId}`);
      return view;
    };
    SessionService.prototype.completeDesk = async function mockCompleteDesk(sessionId: string) {
      calls.push(`desk:${sessionId}`);
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        completedIds: [sessionId],
      };
    };

    const { server: completeServer, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const defaultResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/complete`, {
        method: "POST",
      });
      expect(defaultResponse.status).toBe(200);
      await expect(defaultResponse.json()).resolves.toMatchObject({ id: "demo-1" });

      const deskResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "desk" }),
      });
      expect(deskResponse.status).toBe(200);
      await expect(deskResponse.json()).resolves.toMatchObject({
        completedIds: ["demo-1"],
      });

      const invalidResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "project" }),
      });
      expect(invalidResponse.status).toBe(400);
    } finally {
      SessionService.prototype.complete = originalComplete;
      SessionService.prototype.completeDesk = originalCompleteDesk;
      await completeServer.stop();
    }

    expect(calls).toEqual(["session:demo-1", "desk:demo-1"]);
  });

  it("returns 409 todo_ledger_empty naming the fix when completing an empty ledger", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalComplete = SessionService.prototype.complete;
    SessionService.prototype.complete = async function mockComplete(sessionId: string) {
      throw new TodoEmptyLedgerError([sessionId]);
    };

    let server: StartedServer | undefined;
    try {
      const { server: startedServer, port } = await startFixtureServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      });
      server = startedServer;

      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/complete`, {
        method: "POST",
      });
      expect(response.status).toBe(409);
      const body = (await response.json()) as {
        code: string;
        sessionId: string;
        error: string;
      };
      expect(body.code).toBe("todo_ledger_empty");
      expect(body.sessionId).toBe("demo-1");
      expect(body.error).toContain("$SPUR_TODO_COMMAND");
      expect(body.error).toContain("add");
    } finally {
      SessionService.prototype.complete = originalComplete;
      await server?.stop();
    }
  });

  it("returns 409 todo_open_work with an actionable error alongside the sessions array", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalComplete = SessionService.prototype.complete;
    SessionService.prototype.complete = async function mockComplete(sessionId: string) {
      throw new TodoOpenWorkError([{ sessionId, openItemIds: ["item-1"], heldItemIds: [] }]);
    };

    let server: StartedServer | undefined;
    try {
      const { server: startedServer, port } = await startFixtureServer(configPath, {
        info: () => undefined,
        warn: () => undefined,
      });
      server = startedServer;

      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/complete`, {
        method: "POST",
      });
      expect(response.status).toBe(409);
      const body = (await response.json()) as {
        code: string;
        sessions: Array<{ sessionId: string; openItemIds: string[]; heldItemIds: string[] }>;
        error: string;
      };
      expect(body.code).toBe("todo_open_work");
      expect(body.sessions).toEqual([
        { sessionId: "demo-1", openItemIds: ["item-1"], heldItemIds: [] },
      ]);
      expect(body.error).toContain("$SPUR_TODO_COMMAND");
    } finally {
      SessionService.prototype.complete = originalComplete;
      await server?.stop();
    }
  });

  it("streams session artifact content through GET /sessions/:id/artifacts/:artifactId", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    const artifactPath = join(root, "shot.png");
    await writeFile(artifactPath, "artifact-bytes", "utf8");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const getArtifact = SessionService.prototype.getArtifact;
    SessionService.prototype.getArtifact = function mockGetArtifact() {
      return {
        id: "shot.png",
        name: "shot.png",
        size: 14,
        mimeType: "image/png",
        kind: "image",
        origin: "intentional",
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        path: artifactPath,
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/artifacts/shot.png`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("content-disposition")).toContain("inline");
      expect(response.headers.get("content-security-policy")).toBeNull();
      await expect(response.text()).resolves.toBe("artifact-bytes");
    } finally {
      SessionService.prototype.getArtifact = getArtifact;
      await server.stop();
    }
  });

  it("streams a nested artifact through GET /sessions/:id/artifacts/:path", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const session: SessionRecord = {
      id: "demo-nested",
      project: "demo",
      agent: "claude",
      prompt: "ship it",
      branch: "demo-nested",
      worktree: true,
      worktreePath: join(worktreeDir, "demo", "demo-nested"),
      tmuxSession: "demo-nested",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-04-15T00:00:00.000Z",
      updatedAt: "2026-04-15T00:00:00.000Z",
    };
    writeSession(dataDir, session);
    const artifactsDir = sessionArtifactsDir(dataDir, session.id);
    await mkdir(join(artifactsDir, "design"), { recursive: true });
    await writeFile(join(artifactsDir, "design", "design-spec.md"), "# Spec", "utf8");

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-nested/artifacts/design/design-spec.md`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toContain('filename="design-spec.md"');
      await expect(response.text()).resolves.toBe("# Spec");
    } finally {
      await server.stop();
    }
  });

  it("answers 404 for an artifact id that escapes the artifacts root", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const session: SessionRecord = {
      id: "demo-escape",
      project: "demo",
      agent: "claude",
      prompt: "ship it",
      branch: "demo-escape",
      worktree: true,
      worktreePath: join(worktreeDir, "demo", "demo-escape"),
      tmuxSession: "demo-escape",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-04-15T00:00:00.000Z",
      updatedAt: "2026-04-15T00:00:00.000Z",
    };
    writeSession(dataDir, session);
    await mkdir(sessionArtifactsDir(dataDir, session.id), { recursive: true });

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      // A ".." segment bounded by a real "/" is dot-segment-normalized by the client's own
      // URL parser before the request leaves — even when the dots themselves are percent-
      // encoded (WHATWG URL normalization decodes a segment to check for "." and ".." before
      // it decides whether to remove it). Encoding the SLASH instead keeps the whole tail one
      // opaque segment through the client parser; the daemon route captures it whole and only
      // decodes once it owns the string, so the traversal survives to parseArtifactRelativePath.
      const response = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-escape/artifacts/..%2F..%2Fetc%2Fpasswd`,
      );
      expect(response.status).toBe(404);
      const body = await response.text();
      expect(body).toContain("Artifact not found:");
    } finally {
      await server.stop();
    }
  });

  it("answers 404 for a symlink that resolves outside the artifacts root", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const session: SessionRecord = {
      id: "demo-symlink-escape",
      project: "demo",
      agent: "claude",
      prompt: "ship it",
      branch: "demo-symlink-escape",
      worktree: true,
      worktreePath: join(worktreeDir, "demo", "demo-symlink-escape"),
      tmuxSession: "demo-symlink-escape",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-04-15T00:00:00.000Z",
      updatedAt: "2026-04-15T00:00:00.000Z",
    };
    writeSession(dataDir, session);
    const artifactsDir = sessionArtifactsDir(dataDir, session.id);
    await mkdir(artifactsDir, { recursive: true });
    const outsideDir = join(root, "outside");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "top secret", "utf8");
    await symlink(join(outsideDir, "secret.txt"), join(artifactsDir, "evil"), "file");

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-symlink-escape/artifacts/evil`,
      );
      expect(response.status).toBe(404);
      const body = await response.text();
      expect(body).toContain("Artifact not found:");
    } finally {
      await server.stop();
    }
  });

  it("answers 404, not 500, for an artifact id with an invalid percent-encoding", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const session: SessionRecord = {
      id: "demo-bad-encoding",
      project: "demo",
      agent: "claude",
      prompt: "ship it",
      branch: "demo-bad-encoding",
      worktree: true,
      worktreePath: join(worktreeDir, "demo", "demo-bad-encoding"),
      tmuxSession: "demo-bad-encoding",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-04-15T00:00:00.000Z",
      updatedAt: "2026-04-15T00:00:00.000Z",
    };
    writeSession(dataDir, session);
    await mkdir(sessionArtifactsDir(dataDir, session.id), { recursive: true });

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      // "%E0%A4%A" is a truncated UTF-8 sequence: decodeURIComponent throws a URIError on
      // it. That's an artifact id nothing can ever match, so it must answer 404 like any
      // other unknown id — never the generic 500 an uncaught URIError falls through to.
      const response = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-bad-encoding/artifacts/%E0%A4%A`,
      );
      expect(response.status).toBe(404);
      const body = await response.text();
      expect(body).toContain("Artifact not found:");
    } finally {
      await server.stop();
    }
  });

  it("keeps the html artifact sandbox identical to the web preview frames", async () => {
    // The web package cannot import from v2, so the flag list exists twice. Drift
    // between the CSP header and the iframe sandbox must fail here, not in a browser.
    const flagPattern = /ARTIFACT_HTML_SANDBOX = "([^"]+)"/;
    const daemonSource = await readFile(new URL("../../src/server.ts", import.meta.url), "utf8");
    const webSource = await readFile(
      new URL("../../../packages/web/src/lib/artifact-html.ts", import.meta.url),
      "utf8",
    );

    const daemonPolicy = daemonSource.match(flagPattern)?.[1];
    const webFlags = webSource.match(flagPattern)?.[1];

    expect(webFlags).toBeTruthy();
    expect(daemonPolicy).toBe(`sandbox ${webFlags}`);
    expect(daemonPolicy).not.toContain("allow-same-origin");
  });

  it("hands SVG artifacts over as downloads so they never render on Spur's origin", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    const artifactPath = join(root, "chart.svg");
    await writeFile(artifactPath, "<svg xmlns='http://www.w3.org/2000/svg'/>", "utf8");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const getArtifact = SessionService.prototype.getArtifact;
    SessionService.prototype.getArtifact = function mockGetArtifact() {
      return {
        id: "chart.svg",
        name: "chart.svg",
        size: 38,
        mimeType: "image/svg+xml",
        kind: "image",
        origin: "intentional",
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        path: artifactPath,
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/artifacts/chart.svg`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/svg+xml");
      expect(response.headers.get("content-disposition")).toContain("attachment");
      await response.text();
    } finally {
      SessionService.prototype.getArtifact = getArtifact;
      await server.stop();
    }
  });

  it("sandboxes HTML artifacts served through GET /sessions/:id/artifacts/:artifactId", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    const artifactPath = join(root, "report.html");
    await writeFile(artifactPath, "<h1>Report</h1>", "utf8");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const getArtifact = SessionService.prototype.getArtifact;
    SessionService.prototype.getArtifact = function mockGetArtifact() {
      return {
        id: "report.html",
        name: "report.html",
        size: 15,
        mimeType: "text/html; charset=utf-8",
        kind: "text",
        origin: "intentional",
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        path: artifactPath,
      };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/artifacts/report.html`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("content-disposition")).toContain("inline");
      expect(response.headers.get("content-security-policy")).toBe(
        "sandbox allow-scripts allow-forms allow-popups allow-modals",
      );
      await expect(response.text()).resolves.toBe("<h1>Report</h1>");
    } finally {
      SessionService.prototype.getArtifact = getArtifact;
      await server.stop();
    }
  });

  it("returns 404 for GET /sessions/:id and /sessions/:id/conversation when the session is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const sessionResponse = await fetch(`http://127.0.0.1:${port}/sessions/does-not-exist`);
      expect(sessionResponse.status).toBe(404);
      await expect(sessionResponse.text()).resolves.toContain("Session not found");

      const conversationResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/does-not-exist/conversation`,
      );
      expect(conversationResponse.status).toBe(404);
      await expect(conversationResponse.text()).resolves.toContain("Session not found");
    } finally {
      await server.stop();
    }
  });

  it("routes POST /sessions/:id/self-destruct and returns the completed session", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalSelfDestruct = SessionService.prototype.selfDestruct;
    SessionService.prototype.selfDestruct = async function mockSelfDestruct(sessionId: string) {
      return {
        lifecycle: { instanceId: this.info().lifecycleInstanceId, revision: 0, operation: null },
        id: sessionId,
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", sessionId),
        tmuxSession: sessionId,
        launchCommand: "",
        status: "completed",
        state: "stopped",
        runtimeAlive: false,
        workspaceExists: false,
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
        lastActivityAt: "2026-04-15T00:00:00.000Z",
        artifacts: [],
        services: [],
        sidecars: [],
      } satisfies SessionView;
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const completed = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/self-destruct`, {
        method: "POST",
      });
      expect(completed.status).toBe(200);
      await expect(completed.json()).resolves.toMatchObject({
        id: "demo-1",
        status: "completed",
      });
    } finally {
      SessionService.prototype.selfDestruct = originalSelfDestruct;
      await server.stop();
    }
  });

  it("serves session memory routes with validation and missing-key errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const session: SessionRecord = {
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "claude --dangerously-skip-permissions",
        status: "running",
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
      };
      writeSession(dataDir, session);

      const setResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/session-memory/decision.api`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: "Use HTTP API", tags: ["API"] }),
        },
      );
      expect(setResponse.status).toBe(200);
      await expect(setResponse.json()).resolves.toMatchObject({
        record: {
          key: "decision.api",
          kind: "note",
          body: "Use HTTP API",
          status: "active",
          tags: ["api"],
        },
      });

      const listResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/session-memory`);
      expect(listResponse.status).toBe(200);
      await expect(listResponse.json()).resolves.toMatchObject({
        records: [{ key: "decision.api" }],
      });

      const getResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/session-memory/decision.api`,
      );
      expect(getResponse.status).toBe(200);
      await expect(getResponse.json()).resolves.toMatchObject({
        record: { key: "decision.api", status: "active" },
      });

      const resolveResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/session-memory/decision.api/resolve`,
        { method: "POST" },
      );
      expect(resolveResponse.status).toBe(200);
      await expect(resolveResponse.json()).resolves.toMatchObject({
        record: { key: "decision.api", status: "resolved" },
      });

      const missingKeyResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/session-memory/missing`,
      );
      expect(missingKeyResponse.status).toBe(404);

      const missingSessionResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/missing/session-memory`,
      );
      expect(missingSessionResponse.status).toBe(404);

      const invalidKeyResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/session-memory/Bad`,
      );
      expect(invalidKeyResponse.status).toBe(400);

      const invalidSessionResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/bad%2Fid/session-memory`,
      );
      expect(invalidSessionResponse.status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it("serves shared memory routes with validation and missing-key errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const session: SessionRecord = {
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "claude --dangerously-skip-permissions",
        status: "running",
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
      };
      writeSession(dataDir, session);

      const setResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/shared-memory/project/decision.api`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: "Use HTTP API" }),
        },
      );
      expect(setResponse.status).toBe(200);
      await expect(setResponse.json()).resolves.toEqual({
        scope: "project",
        entry: { key: "decision.api", body: "Use HTTP API" },
      });

      const listResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/shared-memory/project`,
      );
      expect(listResponse.status).toBe(200);
      await expect(listResponse.json()).resolves.toEqual({
        scope: "project",
        keys: ["decision.api"],
      });

      const getResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/shared-memory/project/decision.api`,
      );
      expect(getResponse.status).toBe(200);
      await expect(getResponse.json()).resolves.toEqual({
        scope: "project",
        entry: { key: "decision.api", body: "Use HTTP API" },
      });

      const removeResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/shared-memory/project/decision.api`,
        { method: "DELETE" },
      );
      expect(removeResponse.status).toBe(200);
      await expect(removeResponse.json()).resolves.toEqual({
        scope: "project",
        key: "decision.api",
      });

      const missingKeyResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/shared-memory/project/decision.api`,
      );
      expect(missingKeyResponse.status).toBe(404);

      const missingKeyRemoveResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/shared-memory/project/decision.api`,
        { method: "DELETE" },
      );
      expect(missingKeyRemoveResponse.status).toBe(404);

      const missingSessionResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/missing/shared-memory/project`,
      );
      expect(missingSessionResponse.status).toBe(404);

      const invalidScopeResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/shared-memory/bogus`,
      );
      expect(invalidScopeResponse.status).toBe(400);

      const invalidKeyResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/shared-memory/project/Bad`,
      );
      expect(invalidKeyResponse.status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it("POST /claude-accounts/remove returns 409 when a running session is bound to the account", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const state = vi
      .spyOn(AuthProxy.prototype, "getState")
      .mockResolvedValue({ accounts: [], sessions: [] });
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const session: SessionRecord = {
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "ship it",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "claude --dangerously-skip-permissions",
        status: "running",
        claudeAccountId: "acc-1",
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
      };
      writeSession(dataDir, session);

      const response = await fetch(`http://127.0.0.1:${port}/claude-accounts/remove`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "acc-1" }),
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: expect.stringContaining("in use by a running session"),
      });
    } finally {
      state.mockRestore();
      await server.stop();
    }
  });

  it("POST /claude-accounts/add returns a summary account without the absolute configDir", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    // Stub the login pane so the route mapping is tested without spawning tmux.
    const configure = vi.spyOn(AuthProxy.prototype, "configure").mockResolvedValue();
    const startLoginSpy = vi
      .spyOn(SessionService.prototype, "startAccountLogin")
      .mockResolvedValue({ loginTmuxSession: "claude-login-test" });
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/claude-accounts/add`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "work" }),
      });
      expect(response.status).toBe(201);
      const payload = (await response.json()) as {
        account: Record<string, unknown>;
        loginTmuxSession: string;
      };
      expect(payload.loginTmuxSession).toBe("claude-login-test");
      expect(payload.account).toMatchObject({
        label: "New Claude account",
        authenticated: false,
      });
      expect(payload.account.id).toEqual(expect.any(String));
      expect(payload.account).not.toHaveProperty("configDir");
      expect(payload.account).not.toHaveProperty("identity");
    } finally {
      configure.mockRestore();
      startLoginSpy.mockRestore();
      await server.stop();
    }
  });

  it("serves state subscription routes with validation errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const subscriber: SessionRecord = {
        id: "demo-1",
        project: "demo",
        agent: "claude",
        prompt: "subscriber",
        branch: "demo-1",
        worktree: true,
        worktreePath: join(worktreeDir, "demo", "demo-1"),
        tmuxSession: "demo-1",
        launchCommand: "claude --dangerously-skip-permissions",
        status: "running",
        createdAt: "2026-04-15T00:00:00.000Z",
        updatedAt: "2026-04-15T00:00:00.000Z",
      };
      const target: SessionRecord = {
        ...subscriber,
        id: "demo-2",
        prompt: "target",
        branch: "demo-2",
        worktreePath: join(worktreeDir, "demo", "demo-2"),
        tmuxSession: "demo-2",
      };
      writeSession(dataDir, subscriber);
      writeSession(dataDir, target);

      const createResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/subscriptions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          targetSessionId: "demo-2",
          states: ["error", "needs_input"],
          message: "Check target",
        }),
      });
      expect(createResponse.status).toBe(200);
      await expect(createResponse.json()).resolves.toMatchObject({
        record: {
          id: "state-demo-2",
          targetSessionId: "demo-2",
          states: ["needs_input", "error"],
          message: "Check target",
        },
      });

      const listResponse = await fetch(`http://127.0.0.1:${port}/sessions/demo-1/subscriptions`);
      expect(listResponse.status).toBe(200);
      await expect(listResponse.json()).resolves.toMatchObject({
        records: [{ id: "state-demo-2" }],
      });

      const invalidStateResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/subscriptions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetSessionId: "demo-2", states: ["blocked"] }),
        },
      );
      expect(invalidStateResponse.status).toBe(400);

      const malformedResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/subscriptions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify([]),
        },
      );
      expect(malformedResponse.status).toBe(400);

      const removeResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/subscriptions/state-demo-2/remove`,
        { method: "POST" },
      );
      expect(removeResponse.status).toBe(200);
      await expect(removeResponse.json()).resolves.toEqual({ records: [] });
    } finally {
      await server.stop();
    }
  });

  it("rejects an invalid spawn-time subscriptions payload without spawning", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const spawnSpy = vi.spyOn(SessionService.prototype, "spawn");
    const spawnInBackgroundSpy = vi.spyOn(SessionService.prototype, "spawnInBackground");
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const invalidStateResponse = await fetch(`http://127.0.0.1:${port}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project: "demo",
          prompt: "hi",
          subscriptions: [{ targetSessionId: "demo-2", states: ["blocked"] }],
        }),
      });
      expect(invalidStateResponse.status).toBe(400);

      const invalidShapeResponse = await fetch(`http://127.0.0.1:${port}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: "demo", prompt: "hi", subscriptions: {} }),
      });
      expect(invalidShapeResponse.status).toBe(400);

      const backgroundInvalidResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/background`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            project: "demo",
            prompt: "hi",
            subscriptions: [{ targetSessionId: "demo-2", states: ["blocked"] }],
          }),
        },
      );
      expect(backgroundInvalidResponse.status).toBe(400);

      const duplicateTargetResponse = await fetch(`http://127.0.0.1:${port}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project: "demo",
          prompt: "hi",
          subscriptions: [
            { targetSessionId: "demo-2", states: ["waiting"] },
            { targetSessionId: "demo-2", states: ["stopped"] },
          ],
        }),
      });
      expect(duplicateTargetResponse.status).toBe(400);
      const duplicateTargetBody = (await duplicateTargetResponse.json()) as { error?: string };
      expect(duplicateTargetBody.error).toMatch(/must not repeat targetSessionId/);

      const tooManyResponse = await fetch(`http://127.0.0.1:${port}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project: "demo",
          prompt: "hi",
          subscriptions: Array.from({ length: 21 }, (_, i) => ({
            targetSessionId: `demo-${i}`,
            states: ["waiting"],
          })),
        }),
      });
      expect(tooManyResponse.status).toBe(400);
      const tooManyBody = (await tooManyResponse.json()) as { error?: string };
      expect(tooManyBody.error).toMatch(/must not exceed 20 entries/);

      expect(spawnSpy).not.toHaveBeenCalled();
      expect(spawnInBackgroundSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
      spawnInBackgroundSpy.mockRestore();
      await server.stop();
    }
  });

  it("POST /projects creates an unconfigured project and returns 201 with derived id", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const projectDir = join(root, "demo-app");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Demo App", prefix: "stub", path: projectDir }),
      });
      expect(response.status).toBe(201);
      const payload = (await response.json()) as {
        id: string;
        entry: { configured: boolean; prefix: string; path: string };
        projects: Array<{ id: string; configured: boolean }>;
      };
      expect(payload.id).toBe("demo-app");
      expect(payload.entry.configured).toBe(false);
      expect(payload.entry.prefix).toBe("stub");
      expect(payload.entry.path).toBe(projectDir);
      expect(payload.projects.find((p) => p.id === "demo-app")?.configured).toBe(false);

      const list = await fetch(`http://127.0.0.1:${port}/projects`);
      const listed = (await list.json()) as Array<{ id: string; configured: boolean }>;
      expect(listed.find((p) => p.id === "demo-app")?.configured).toBe(false);

      const updatedDir = join(root, "updated");
      await mkdir(updatedDir, { recursive: true });
      const update = await fetch(`http://127.0.0.1:${port}/projects/demo-app`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Demo Two", prefix: "stub2", path: updatedDir }),
      });
      expect(update.status).toBe(200);
      const updated = (await update.json()) as {
        id: string;
        entry: { name: string; prefix: string; path: string };
      };
      expect(updated.id).toBe("demo-app");
      expect(updated.entry.name).toBe("Demo Two");
      expect(updated.entry.prefix).toBe("stub2");
      expect(updated.entry.path).toBe(updatedDir);

      const del = await fetch(`http://127.0.0.1:${port}/projects/demo-app`, {
        method: "DELETE",
      });
      expect(del.status).toBe(200);
      const removed = (await del.json()) as {
        removedKind: string;
        projects: Array<{ id: string }>;
      };
      expect(removed.removedKind).toBe("unconfigured");
      expect(removed.projects.find((p) => p.id === "demo-app")).toBeUndefined();
    } finally {
      await server.stop();
    }
  });

  it("GET /projects carries modes through the HTTP boundary and omits them for a modes-less project", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const plainRepoDir = join(root, "plain-repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    await mkdir(plainRepoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
        "    modes:",
        "      manager:",
        "        skill: manager",
        "        default: true",
        "  plain:",
        `    path: ${plainRepoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`);
      const listed = (await response.json()) as Array<{
        id: string;
        modes?: Record<string, { skill: string; default?: boolean }>;
      }>;
      expect(listed.find((p) => p.id === "demo")?.modes).toEqual({
        manager: { skill: "manager", default: true },
      });
      expect(listed.find((p) => p.id === "plain")).not.toHaveProperty("modes");
    } finally {
      await server.stop();
    }
  });

  it("POST /projects returns 400 when path does not exist without createMissing", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const missingPath = join(root, "missing", "child");
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Demo App", prefix: "stub", path: missingPath }),
      });
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(payload.error).toBe(`path does not exist: ${missingPath}`);
      expect(fs.existsSync(missingPath)).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it("POST /projects with createMissing creates the directory and returns 201", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const missingPath = join(root, "missing", "child");
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          displayName: "Demo App",
          prefix: "stub",
          path: missingPath,
          createMissing: true,
        }),
      });
      expect(response.status).toBe(201);
      const payload = (await response.json()) as {
        id: string;
        entry: { path: string };
      };
      expect(payload.id).toBe("demo-app");
      expect(payload.entry.path).toBe(missingPath);
      expect(fs.existsSync(missingPath)).toBe(true);
      expect(fs.statSync(missingPath).isDirectory()).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("POST /projects with createMissing still 400s when path is an existing file", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const filePath = join(root, "not-a-dir.txt");
    await writeFile(filePath, "hello", "utf8");
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          displayName: "Demo App",
          prefix: "stub",
          path: filePath,
          createMissing: true,
        }),
      });
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(payload.error).toBe(`path is not a directory: ${filePath}`);
      expect(fs.statSync(filePath).isFile()).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("POST /projects derives folder under dataDir/projects when path omitted", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Demo App", prefix: "stub" }),
      });
      expect(response.status).toBe(201);
      const payload = (await response.json()) as {
        id: string;
        entry: { path: string };
      };
      expect(payload.id).toBe("demo-app");
      const expectedPath = join(dataDir, "projects", "demo-app");
      expect(payload.entry.path).toBe(expectedPath);
      expect(fs.existsSync(expectedPath)).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("POST /projects derives folder under configured projectsRoot when path omitted", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projectsRoot: ./custom-root",
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Demo App", prefix: "stub" }),
      });
      expect(response.status).toBe(201);
      const payload = (await response.json()) as {
        id: string;
        entry: { path: string };
      };
      expect(payload.id).toBe("demo-app");
      const expectedPath = join(root, "custom-root", "demo-app");
      expect(payload.entry.path).toBe(expectedPath);
      expect(fs.existsSync(expectedPath)).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("POST /projects returns 400 when path is provided but blank", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Demo App", prefix: "stub", path: "" }),
      });
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(payload.error).toBe("path must be a non-empty string when provided");
    } finally {
      await server.stop();
    }
  });

  it("POST /projects rejects missing fields with 400", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "  ", prefix: "x", path: "/tmp" }),
      });
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(payload.error).toMatch(/displayName/);
    } finally {
      await server.stop();
    }
  });

  it("PATCH /projects/:id returns 400 for invalid JSON bodies", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      for (const { body, error } of [
        { body: "not-json", error: "Invalid JSON in request body" },
        { body: "null", error: "Request body must be a JSON object" },
      ]) {
        const response = await fetch(`http://127.0.0.1:${port}/projects/demo`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body,
        });
        const payload = (await response.json()) as { error: string };

        expect(response.status).toBe(400);
        expect(payload.error).toBe(error);
      }
    } finally {
      await server.stop();
    }
  });

  it("DELETE /projects/:id returns 404 for unknown ids", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects/missing`, {
        method: "DELETE",
      });
      expect(response.status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it("routes slash command suggestion endpoints through the session service", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
      "utf8",
    );

    const originalProjectSuggestions = SessionService.prototype.getProjectSuggestions;
    const originalSessionSuggestions = SessionService.prototype.getSessionSuggestions;
    SessionService.prototype.getProjectSuggestions = async function mockProjectSuggestions() {
      return { agent: "claude", commands: [], skills: [], agents: [] };
    };
    SessionService.prototype.getSessionSuggestions = async function mockSessionSuggestions() {
      return { agent: "codex", commands: [], skills: [], agents: [] };
    };

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const projectResponse = await fetch(
        `http://127.0.0.1:${port}/projects/demo/slash-commands?agent=claude`,
      );
      expect(projectResponse.status).toBe(200);
      await expect(projectResponse.json()).resolves.toMatchObject({ agent: "claude" });

      const sessionResponse = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-a1/slash-commands`,
      );
      expect(sessionResponse.status).toBe(200);
      await expect(sessionResponse.json()).resolves.toMatchObject({ agent: "codex" });
    } finally {
      SessionService.prototype.getProjectSuggestions = originalProjectSuggestions;
      SessionService.prototype.getSessionSuggestions = originalSessionSuggestions;
      await server.stop();
    }
  });

  it("resolves spawn defaults so a client can preselect a concrete model and workspace mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
        "    worktree: false",
        "    defaultModels:",
        "      claude: sonnet",
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const claudeResponse = await fetch(
        `http://127.0.0.1:${port}/projects/demo/spawn-defaults?agent=claude`,
      );
      expect(claudeResponse.status).toBe(200);
      await expect(claudeResponse.json()).resolves.toEqual({
        model: "sonnet",
        worktree: false,
        reasoningEffort: null,
      });

      const codexResponse = await fetch(
        `http://127.0.0.1:${port}/projects/demo/spawn-defaults?agent=codex`,
      );
      expect(codexResponse.status).toBe(200);
      await expect(codexResponse.json()).resolves.toEqual({
        model: null,
        worktree: false,
        reasoningEffort: null,
      });

      const badAgentResponse = await fetch(
        `http://127.0.0.1:${port}/projects/demo/spawn-defaults?agent=nope`,
      );
      expect(badAgentResponse.status).toBe(400);

      const missingProjectResponse = await fetch(
        `http://127.0.0.1:${port}/projects/missing/spawn-defaults?agent=claude`,
      );
      expect(missingProjectResponse.status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it("disconnects a symlink alias and reconnects its fresh retarget", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    const oldDir = join(root, "old");
    const freshDir = join(root, "fresh");
    const aliasDir = join(root, "alias");
    await mkdir(repoDir, { recursive: true });
    await mkdir(oldDir, { recursive: true });
    await mkdir(freshDir, { recursive: true });

    const bootstrapConfigPath = join(root, "spur.yaml");
    await writeFile(
      bootstrapConfigPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  base:",
        `    path: ${repoDir}`,
        "",
      ].join("\n"),
      "utf8",
    );
    const oldConfigPath = join(oldDir, "spur.yaml");
    const freshConfigPath = join(freshDir, "spur.yaml");
    await writeFile(
      oldConfigPath,
      ["projects:", "  old:", `    path: ${oldDir}`, "    sessionPrefix: old", ""].join("\n"),
      "utf8",
    );
    await writeFile(
      freshConfigPath,
      ["projects:", "  fresh:", `    path: ${freshDir}`, "    sessionPrefix: fresh", ""].join("\n"),
      "utf8",
    );
    fs.symlinkSync(oldDir, aliasDir, "dir");
    const aliasConfigPath = join(aliasDir, "spur.yaml");

    const { server, port } = await startFixtureServer(bootstrapConfigPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const connectOld = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: aliasConfigPath }),
      });
      expect(connectOld.status).toBe(200);

      const disconnect = await fetch(`http://127.0.0.1:${port}/projects/disconnect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: aliasConfigPath }),
      });
      expect(disconnect.status).toBe(200);

      await rm(aliasDir);
      fs.symlinkSync(freshDir, aliasDir, "dir");

      const reconnect = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: aliasConfigPath }),
      });
      expect(reconnect.status).toBe(200);
      const payload = (await reconnect.json()) as { projects: Array<{ id: string }> };
      expect(payload.projects.some((project) => project.id === "fresh")).toBe(true);
      expect(payload.projects.some((project) => project.id === "old")).toBe(false);

      expect(readConfigRegistryFile(dataDir).configPaths).toEqual([
        fs.realpathSync(bootstrapConfigPath),
        fs.realpathSync(aliasConfigPath),
      ]);
      expect(fs.realpathSync(aliasConfigPath)).toBe(fs.realpathSync(freshConfigPath));
      expect(readConfigRegistryFile(dataDir).configPaths).not.toContain(
        fs.realpathSync(oldConfigPath),
      );
    } finally {
      await server.stop();
    }
  });

  it("DELETE /projects/:id disconnects a configured project without touching its spur.yaml", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const projectDir = join(root, "project");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const bootstrapConfigPath = join(root, "spur.yaml");
    await writeFile(
      bootstrapConfigPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  base:",
        `    path: ${repoDir}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const projectConfigPath = join(projectDir, "spur.yaml");
    const projectConfigContents = [
      "projects:",
      "  demo:",
      `    path: ${projectDir}`,
      "    sessionPrefix: demo-extra",
      "",
    ].join("\n");
    await writeFile(projectConfigPath, projectConfigContents, "utf8");
    const originalBytes = await readFile(projectConfigPath);
    const originalMtimeMs = fs.statSync(projectConfigPath).mtimeMs;

    const { server, port } = await startFixtureServer(bootstrapConfigPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const connect = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: projectConfigPath }),
      });
      expect(connect.status).toBe(200);

      const response = await fetch(`http://127.0.0.1:${port}/projects/demo`, { method: "DELETE" });
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        removedKind: string;
        projects: Array<{ id: string }>;
      };
      expect(payload.removedKind).toBe("configured");
      expect(payload.projects.find((entry) => entry.id === "demo")).toBeUndefined();

      const subsequent = await fetch(`http://127.0.0.1:${port}/projects`);
      const listed = (await subsequent.json()) as Array<{ id: string }>;
      expect(listed.find((entry) => entry.id === "demo")).toBeUndefined();

      const afterBytes = await readFile(projectConfigPath);
      expect(afterBytes.equals(originalBytes)).toBe(true);
      expect(fs.statSync(projectConfigPath).mtimeMs).toBe(originalMtimeMs);
    } finally {
      await server.stop();
    }
  });

  it("rejects POST /projects/connect for a config inside worktreeDir with 400", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });

    const bootstrapConfigPath = join(root, "spur.yaml");
    await writeFile(
      bootstrapConfigPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  base:",
        `    path: ${repoDir}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const worktreeConfigDir = join(worktreeDir, "proj", "sess");
    await mkdir(worktreeConfigDir, { recursive: true });
    const worktreeConfigPath = join(worktreeConfigDir, "spur.yaml");
    await writeFile(
      worktreeConfigPath,
      ["projects:", "  sess:", `    path: ${worktreeConfigDir}`, ""].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(bootstrapConfigPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: worktreeConfigPath }),
      });
      expect(response.status).toBe(400);
      expect(readConfigRegistryFile(dataDir).configPaths).not.toContain(worktreeConfigPath);
    } finally {
      await server.stop();
    }
  });

  it("drops a registered project directory at boot and rejects connecting one with 400", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });

    const bootstrapConfigPath = join(root, "spur.yaml");
    await writeFile(
      bootstrapConfigPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const extraProjectDir = join(root, "extra-project");
    const extraConfigPath = join(extraProjectDir, "spur.yaml");
    await mkdir(extraProjectDir, { recursive: true });
    await writeFile(
      extraConfigPath,
      [
        "projects:",
        "  extra:",
        `    path: ${extraProjectDir}`,
        "    sessionPrefix: extra",
        "",
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(
      bootstrapConfigPath,
      { info: () => undefined, warn: () => undefined },
      {
        prepareAttempt: async () => {
          await rm(dataDir, { recursive: true, force: true });
          writeConfigRegistryFile(dataDir, {
            configPaths: [extraProjectDir, extraConfigPath],
            unconfiguredProjects: [],
          });
        },
      },
    );

    try {
      const bootRegistry = readConfigRegistryFile(dataDir);
      expect(bootRegistry.configPaths).not.toContain(extraProjectDir);
      expect(bootRegistry.configPaths).toContain(fs.realpathSync(extraConfigPath));

      const response = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: extraProjectDir }),
      });
      expect(response.status).toBe(400);
      const finalRegistry = readConfigRegistryFile(dataDir);
      expect(finalRegistry.configPaths).not.toContain(extraProjectDir);
      expect(finalRegistry.configPaths).toContain(fs.realpathSync(extraConfigPath));
    } finally {
      await server.stop();
    }
  });

  it("rejects POST /projects/disconnect for a relative configPath with 400 instead of resolving it against the daemon cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });

    const bootstrapConfigPath = join(root, "spur.yaml");
    await writeFile(
      bootstrapConfigPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  base:",
        `    path: ${repoDir}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(bootstrapConfigPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/projects/disconnect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: "spur.yaml" }),
      });
      expect(response.status).toBe(400);

      const projectsResponse = await fetch(`http://127.0.0.1:${port}/projects`);
      const listed = (await projectsResponse.json()) as Array<{ id: string }>;
      expect(listed.find((entry) => entry.id === "base")).toBeDefined();
    } finally {
      await server.stop();
    }
  });

  it("POST /projects/connect removes the matching unconfigured stub in a single registry write", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const projectDir = join(root, "xyz-project");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const bootstrapConfigPath = join(root, "spur.yaml");
    await writeFile(
      bootstrapConfigPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const connectedConfigPath = join(projectDir, "spur.yaml");
    await writeFile(
      connectedConfigPath,
      ["projects:", "  xyz:", `    path: ${projectDir}`, "    sessionPrefix: xyz", ""].join("\n"),
      "utf8",
    );

    const registryPath = join(dataDir, "config-registry.json");
    const seededRegistry: ConfigRegistryFile = {
      configPaths: [],
      unconfiguredProjects: [
        { id: "xyz", displayName: "Xyz Stub", prefix: "xyz", path: projectDir },
      ],
    };
    writeConfigRegistryFile(dataDir, seededRegistry);

    const { server, port } = await startFixtureServer(bootstrapConfigPath, {
      info: () => undefined,
      warn: () => undefined,
    });

    // writeJsonFile writes a sibling ".tmp.<pid>.<ts>" file then atomically renames it
    // onto the registry path. Watching the data dir, each registry mutation produces
    // a fresh tmp filename, so counting unique tmp filenames during the connect call
    // gives the number of logical registry writes.
    const tmpRenamesSeen = new Set<string>();
    const dirWatcher = fs.watch(dataDir, (eventType, filename) => {
      if (!filename) return;
      if (eventType !== "rename") return;
      if (!filename.startsWith("config-registry.json.tmp.")) return;
      tmpRenamesSeen.add(filename);
    });

    try {
      // Drain any startup-related events that may arrive after the watcher attaches.
      await new Promise((resolve) => setTimeout(resolve, 50));
      tmpRenamesSeen.clear();

      const response = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ configPath: connectedConfigPath }),
      });
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        ok: boolean;
        projects: Array<{ id: string }>;
      };
      expect(payload.ok).toBe(true);
      expect(payload.projects.find((entry) => entry.id === "xyz")).toBeDefined();

      // Allow watcher events scheduled during the connect call to be observed.
      await new Promise((resolve) => setTimeout(resolve, 50));

      const finalRegistry = readConfigRegistryFile(dataDir);
      expect(finalRegistry.unconfiguredProjects).toEqual([]);
      expect(finalRegistry.configPaths).toContain(connectedConfigPath);

      const persisted = JSON.parse(fs.readFileSync(registryPath, "utf-8")) as ConfigRegistryFile;
      expect(persisted.unconfiguredProjects).toEqual([]);

      expect(tmpRenamesSeen.size).toBe(1);
    } finally {
      dirWatcher.close();
      await server.stop();
    }
  });

  it("refuses to bind the production port from a non-default config path", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-prod-slot-test-"));
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      ["server:", "  port: 4310", `dataDir: ${dataDir}`, `worktreeDir: ${worktreeDir}`].join("\n"),
      "utf8",
    );

    let started: StartedServer | undefined;
    try {
      await expect(
        startServer(configPath, {
          info: () => undefined,
          warn: () => undefined,
        }).then((server) => {
          started = server;
          return server;
        }),
      ).rejects.toThrow(/4310/);
    } finally {
      await started?.stop();
    }

    expect(fs.existsSync(dataDir)).toBe(false);
    expect(fs.existsSync(worktreeDir)).toBe(false);
  });

  it("prunes an orphan registry path at boot and logs a duplicate-project warning once across repeated connects", async () => {
    const root = await mkdtemp(join(tmpdir(), "spur-server-test-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const worktreeDir = join(root, "worktrees");
    await mkdir(repoDir, { recursive: true });

    const bootstrapConfigPath = join(root, "spur.yaml");
    await writeFile(
      bootstrapConfigPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${worktreeDir}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
        "",
      ].join("\n"),
      "utf8",
    );

    // Orphan: file and parent directory are gone before daemon boot.
    const orphanDir = join(root, "orphan-dir");
    const orphanConfigPath = join(orphanDir, "spur.yaml");
    await mkdir(orphanDir, { recursive: true });
    await writeFile(orphanConfigPath, "projects:\n  ghost:\n    path: /tmp/ghost\n", "utf8");
    await rm(orphanDir, { recursive: true, force: true });
    const missingParentAlivePath = join(root, "temporarily-missing.yaml");

    // Duplicate: this config conflicts with the bootstrap "demo" project id.
    const duplicateProjectDir = join(root, "dup-project");
    const duplicateConfigPath = join(duplicateProjectDir, "spur.yaml");
    await mkdir(duplicateProjectDir, { recursive: true });
    await writeFile(
      duplicateConfigPath,
      [
        "projects:",
        "  demo:",
        `    path: ${duplicateProjectDir}`,
        "    sessionPrefix: demo-dup",
        "",
      ].join("\n"),
      "utf8",
    );

    const { server, port } = await startFixtureServer(
      bootstrapConfigPath,
      { info: () => undefined, warn: () => undefined },
      {
        prepareAttempt: async () => {
          await rm(dataDir, { recursive: true, force: true });
          resetEventLogCollapse();
          writeConfigRegistryFile(dataDir, {
            configPaths: [orphanConfigPath, missingParentAlivePath],
            unconfiguredProjects: [],
          });
        },
      },
    );

    try {
      const bootRegistry = readConfigRegistryFile(dataDir);
      expect(bootRegistry.configPaths).not.toContain(orphanConfigPath);
      expect(bootRegistry.configPaths).toContain(missingParentAlivePath);
      expect(readEventLog(dataDir).some((entry) => entry.event.endsWith(".pruned"))).toBe(false);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await fetch(`http://127.0.0.1:${port}/projects/connect`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ configPath: duplicateConfigPath }),
        });
        expect(response.status).toBe(200);
      }

      const finalRegistry = readConfigRegistryFile(dataDir);
      expect(finalRegistry.configPaths).not.toContain(orphanConfigPath);
      expect(finalRegistry.configPaths).toContain(missingParentAlivePath);
      expect(finalRegistry.configPaths).toContain(fs.realpathSync(duplicateConfigPath));
    } finally {
      await server.stop();
    }

    // Both registry problems are distinct but share level+event+sessionId, so
    // warn collapse holds the second until a flush. Shutdown flushes it, which
    // is why this reads the log after stop() rather than inside the try.
    const registryWarnings = readEventLog(dataDir).filter(
      (entry) => entry.event === "daemon.registry.warning",
    );
    expect(registryWarnings).toHaveLength(2);
  });
});

describe("GET /sessions abort", () => {
  async function startFixture() {
    const root = await mkdtemp(join(tmpdir(), "spur-server-abort-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    await mkdir(repoDir);
    const configPath = join(root, "spur.yaml");
    await writeFile(
      configPath,
      [
        "server:",
        "  host: 127.0.0.1",
        `dataDir: ${dataDir}`,
        `worktreeDir: ${join(root, "worktrees")}`,
        "projects:",
        "  demo:",
        `    path: ${repoDir}`,
      ].join("\n"),
    );
    const { server, port } = await startFixtureServer(configPath, {
      info: () => undefined,
      warn: () => undefined,
    });
    return { server, port, dataDir, root };
  }

  const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

  const failedRequests = (dataDir: string) =>
    readEventLog(dataDir).filter(
      (entry) => entry.event === "http.request.failed" && entry.path === "/sessions",
    );

  type ListOptions = Parameters<SessionService["list"]>[0];

  function holdList(server: StartedServer) {
    let signal: AbortSignal | undefined;
    let settle: (action: "resolve" | "reject") => void = () => undefined;
    const spy = vi.spyOn(server, "list").mockImplementation((options: ListOptions) => {
      signal = options?.signal;
      return new Promise((resolve, reject) => {
        settle = (action) => (action === "resolve" ? resolve([]) : reject(signal?.reason));
      });
    });
    return { spy, signal: () => signal, settle: (action: "resolve" | "reject") => settle(action) };
  }

  it("logs and writes nothing when list rejects after the client disconnects", async () => {
    const { server, port, dataDir, root } = await startFixture();
    const held = holdList(server);
    let failed: unknown[];
    try {
      const client = new AbortController();
      const request = fetch(`http://127.0.0.1:${port}/sessions`, { signal: client.signal });
      const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(held.spy).toHaveBeenCalledTimes(1));
      client.abort();
      await vi.waitFor(() => expect(held.signal()?.aborted).toBe(true));
      held.settle("reject");
      await macrotask();
      await rejected;
    } finally {
      vi.restoreAllMocks();
      await server.stop();
      failed = failedRequests(dataDir);
      await rm(root, { recursive: true, force: true });
    }
    expect(failed).toHaveLength(0);
  });

  it("sends nothing when list resolves after the client disconnects", async () => {
    const { server, port, dataDir, root } = await startFixture();
    const held = holdList(server);
    let failed: unknown[];
    try {
      const client = new AbortController();
      const request = fetch(`http://127.0.0.1:${port}/sessions`, { signal: client.signal });
      const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(held.spy).toHaveBeenCalledTimes(1));
      client.abort();
      await vi.waitFor(() => expect(held.signal()?.aborted).toBe(true));
      const info = vi.spyOn(server, "info");
      info.mockClear();
      held.settle("resolve");
      await macrotask();
      await rejected;
      expect(info).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await server.stop();
      failed = failedRequests(dataDir);
      await rm(root, { recursive: true, force: true });
    }
    expect(failed).toHaveLength(0);
  });

  it("does not abort a request that completes normally", async () => {
    const { server, port, root } = await startFixture();
    const held = holdList(server);
    try {
      const request = fetch(`http://127.0.0.1:${port}/sessions`);
      await vi.waitFor(() => expect(held.spy).toHaveBeenCalledTimes(1));
      held.settle("resolve");
      const response = await request;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
      await macrotask();
      expect(held.signal()?.aborted).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});
