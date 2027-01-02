// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/spur-daemon", () => ({
  SpurDaemonError: class SpurDaemonError extends Error {
    readonly status: number;
    readonly payload: unknown;

    constructor(message: string, status: number, payload?: unknown) {
      super(message);
      this.name = "SpurDaemonError";
      this.status = status;
      this.payload = payload;
    }
  },
  isSpurDaemonError: (error: unknown) =>
    error instanceof Error &&
    error.name === "SpurDaemonError" &&
    typeof (error as { status?: unknown }).status === "number",
  spurRequestJson: vi.fn(),
  spurRequest: vi.fn(),
  spurJsonInit: vi.fn((method: string, body?: unknown) => ({
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })),
}));

vi.mock("@/lib/voice", () => ({
  readVoiceStatus: vi.fn(),
  transcribeAudio: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(),
  statfs: vi.fn(),
}));

// Prevent GitHub/GitLab status routes from shelling out to auth CLIs.
vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => ""),
  execFile: vi.fn(
    (
      _cmd: string,
      _args: string[],
      _opts:
        | { timeout?: number; maxBuffer?: number }
        | ((error: Error | null, stdout: string, stderr: string) => void),
      cb?: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const callback = typeof _opts === "function" ? _opts : cb;
      callback?.(null, "", "");
    },
  ),
}));

import { SpurDaemonError, spurRequest, spurRequestJson } from "@/lib/spur-daemon";
import { readVoiceStatus, transcribeAudio } from "@/lib/voice";
import { readFile, statfs } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resetGitHubApiStateForTests } from "@/lib/github-api";
import { resetGitHubStatusForTests } from "@/lib/github-status";
import { resetGitLabApiStateForTests } from "@/lib/gitlab-api";
import { resetGitLabStatusForTests } from "@/lib/gitlab-status";
import { resetResourceMonitoringForTests } from "@/lib/resource-monitoring";
import { GET as getGitHubStatus } from "@/app/api/github-status/route";
import { GET as getGitLabStatus } from "@/app/api/gitlab-status/route";
import { GET as listSessions } from "@/app/api/sessions/route";
import { GET as getSession } from "@/app/api/sessions/[id]/route";
import { GET as getSessionTodo } from "@/app/api/sessions/[id]/todo/route";
import { GET as getArtifact } from "@/app/api/sessions/[id]/artifacts/[...artifactId]/route";
import { POST as updateTags } from "@/app/api/sessions/[id]/tags/route";
import { POST as spawnSession } from "@/app/api/spawn/route";
import { POST as diagnoseUpdate } from "@/app/api/diagnose-update/route";
import { GET as runtimeVoiceStatus } from "@/app/api/runtime/voice/route";
import { GET as runtimeResources } from "@/app/api/runtime/resources/route";
import { POST as transcribeVoice } from "@/app/api/runtime/voice/transcribe/route";
import { POST as sendMessage } from "@/app/api/sessions/[id]/send/route";
import { POST as updateWakeMessage } from "@/app/api/sessions/[id]/wake/route";
import { POST as removeQueuedMessage } from "@/app/api/sessions/[id]/queue/remove/route";
import { POST as flushQueuedMessage } from "@/app/api/sessions/[id]/queue/flush/route";
import { POST as answerQuestion } from "@/app/api/sessions/[id]/answer/route";
import { POST as markOpened } from "@/app/api/sessions/[id]/opened/route";
import { POST as updateSessionTitle } from "@/app/api/sessions/[id]/title/route";
import { POST as pauseSession } from "@/app/api/sessions/[id]/pause/route";
import { POST as completeSession } from "@/app/api/sessions/[id]/complete/route";
import { POST as killSession } from "@/app/api/sessions/[id]/kill/route";
import { POST as restoreSession } from "@/app/api/sessions/[id]/restore/route";
import { POST as reopenSession } from "@/app/api/sessions/[id]/reopen/route";
import { POST as respawnSession } from "@/app/api/sessions/[id]/respawn/route";
import { POST as handoffSession } from "@/app/api/sessions/[id]/handoff/route";
import { POST as startSidecar } from "@/app/api/sessions/[id]/sidecars/[name]/start/route";
import { POST as stopSidecar } from "@/app/api/sessions/[id]/sidecars/[name]/stop/route";
import { GET as getSessionLogs } from "@/app/api/sessions/[id]/logs/route";
import { GET as getPrStatus } from "@/app/api/pr-status/route";
import { POST as postPrStatusBatch } from "@/app/api/pr-status/batch/route";
import { POST as mergePr } from "@/app/api/pr-status/merge/route";
import { POST as runPreflight } from "@/app/api/preflight/route";
import { POST as allocatePreflight } from "@/app/api/projects/[id]/preflight-batches/route";
import { GET as getSessionConversation } from "@/app/api/sessions/[id]/conversation/route";
import { DELETE as deleteProject, PATCH as updateProject } from "@/app/api/projects/[id]/route";
import { POST as createProject } from "@/app/api/projects/route";
import { POST as switchAuth } from "@/app/api/sessions/[id]/switch-auth/route";
import { GET as listAuthAccounts, POST as addAuthAccount } from "@/app/api/auth-accounts/route";
import { DELETE as removeAuthAccount } from "@/app/api/auth-accounts/[id]/route";
import { POST as startAuthLogin } from "@/app/api/auth-accounts/[id]/login/route";
import { POST as submitAuthLoginInput } from "@/app/api/auth-accounts/[id]/login-input/route";
import { GET as readAuthLoginStatus } from "@/app/api/auth-accounts/[id]/login-status/route";
import { POST as saveAuthApiKey } from "@/app/api/auth-accounts/[id]/api-key/route";
import { GET as listAuthAlerts } from "@/app/api/auth-alerts/route";
import { POST as startTerminalLogin } from "@/app/api/auth-terminal-logins/route";
import {
  DELETE as stopTerminalLogin,
  GET as readTerminalLogin,
} from "@/app/api/auth-terminal-logins/[id]/route";
import { PATCH as updateAuthPool } from "@/app/api/auth-pools/[provider]/route";
import { GET as getSpawnDefaults } from "@/app/api/projects/[id]/spawn-defaults/route";
import { GET as getCronJobs } from "@/app/api/cron/route";
import { GET as getUsage } from "@/app/api/usage/route";
import { GET as getCronDraft, PATCH as patchCronDraft } from "@/app/api/cron/edit/route";
import { POST as postAutoUpdate } from "@/app/api/runtime/auto-update/route";

const mockedSpurRequestJson = vi.mocked(spurRequestJson);
const mockedSpurRequest = vi.mocked(spurRequest);
const mockedReadVoiceStatus = vi.mocked(readVoiceStatus);
const mockedTranscribeAudio = vi.mocked(transcribeAudio);
const mockedReadFile = vi.mocked(readFile);
const mockedStatfs = vi.mocked(statfs);
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

function sessionFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "api-a1",
    project: "api",
    agent: "claude",
    prompt: "Fix auth",
    branch: "feat/auth",
    worktree: true,
    tmuxSession: "api-a1",
    status: "running",
    state: "working",
    createdAt: "2026-04-02T10:00:00.000Z",
    updatedAt: "2026-04-02T10:00:00.000Z",
    lastActivityAt: "2026-04-02T10:00:00.000Z",
    runtimeAlive: true,
    workspaceExists: true,
    worktreePath: "/tmp/api-a1",
    services: [],
    artifacts: [],
    lifecycle: { instanceId: "daemon-test", revision: 0, operation: null },
    ...overrides,
  };
}

function ghOk(body: unknown = { login: "spur" }) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function ghErr(status: number, body: unknown = {}) {
  return {
    ok: false,
    status,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("Spur web API routes", () => {
  beforeEach(() => {
    mockedSpurRequestJson.mockReset();
    mockedSpurRequest.mockReset();
    mockedReadVoiceStatus.mockReset();
    mockedTranscribeAudio.mockReset();
    mockedReadFile.mockReset();
    mockedStatfs.mockReset();
    resetGitHubApiStateForTests();
    resetGitHubStatusForTests();
    resetGitLabApiStateForTests();
    resetGitLabStatusForTests();
    resetResourceMonitoringForTests();
    if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
  });

  // ── GET /api/sessions ──────────────────────────────────────────────────

  it("GET /api/sessions returns parseable dashboard JSON when the browser accepts gzip", async () => {
    mockedSpurRequest.mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          sessionFixture(),
          sessionFixture({
            id: "done-1",
            status: "completed",
            state: "stopped",
            runtimeAlive: false,
            tmuxSession: null,
            worktreePath: "/tmp/done-1",
          }),
        ]),
        { headers: { "x-spur-lifecycle-instance-id": "daemon-test" } },
      ),
    );
    mockedSpurRequestJson
      .mockResolvedValueOnce([
        { id: "api", name: "API" },
        { id: "web", name: "Web" },
      ])
      .mockResolvedValueOnce([
        {
          provider: "jira",
          projectId: "api",
          backlogId: "features",
          externalId: "10001",
          key: "WEB-17",
          title: "Fix checkout",
          url: "https://jira.example.com/browse/WEB-17",
          fetchedAt: "2026-06-16T12:00:00.000Z",
          position: 0,
        },
      ]);

    const response = await listSessions(
      new NextRequest("http://localhost:3000/api/sessions", {
        headers: { "accept-encoding": "gzip, deflate, br" },
      }),
    );
    const payload = (await response.json()) as {
      sessions: unknown[];
      backlog: unknown[];
      daemonAlive: boolean;
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(payload.sessions).toHaveLength(2);
    expect(payload.backlog).toHaveLength(1);
    expect(payload.daemonAlive).toBe(true);
    expect(payload).toMatchObject({ lifecycleInstanceId: "daemon-test" });
    expect(mockedSpurRequestJson).toHaveBeenNthCalledWith(2, "/backlog/available");
    expect(mockedSpurRequest).toHaveBeenCalledWith("/sessions?includeCompleted=1&view=dashboard");
    expect(payload.sessions[1]).toMatchObject({ id: "done-1", status: "completed" });
  });

  it("GET /api/sessions returns only configured spawn project options", async () => {
    mockedSpurRequest.mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          sessionFixture(),
          sessionFixture({
            id: "ops-a1",
            project: "ops",
            tmuxSession: "ops-a1",
            worktreePath: "/tmp/ops-a1",
          }),
        ]),
        { headers: { "x-spur-lifecycle-instance-id": "daemon-test" } },
      ),
    );
    mockedSpurRequestJson
      .mockResolvedValueOnce([{ id: "sp", name: "Spur Core" }])
      .mockResolvedValueOnce([]);

    const response = await listSessions(new NextRequest("http://localhost:3000/api/sessions"));
    const payload = (await response.json()) as { projects: Array<{ id: string; name: string }> };

    expect(response.status).toBe(200);
    expect(payload.projects).toEqual([{ id: "sp", name: "Spur Core" }]);
  });

  it("GET /api/sessions returns 502 when daemon fails", async () => {
    mockedSpurRequest.mockRejectedValue(new Error("Connection refused"));
    mockedSpurRequestJson.mockRejectedValue(new Error("Connection refused"));

    const response = await listSessions(new NextRequest("http://localhost:3000/api/sessions"));
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(502);
    expect(payload.error).toBe("Connection refused");
  });

  it("GET /api/sessions preserves daemon validation status", async () => {
    mockedSpurRequest.mockRejectedValue(new SpurDaemonError("bad request", 400));
    mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("bad request", 400));

    const response = await listSessions(new NextRequest("http://localhost:3000/api/sessions"));
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(payload.error).toBe("bad request");
    expect(response.headers.get("vary")).toBe("X-Spur-Session-Summary");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  // ── GET /api/sessions/:id ──────────────────────────────────────────────

  it("GET /api/sessions preserves the producing epoch for an empty list without /info", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response("[]", {
        headers: { "x-spur-lifecycle-instance-id": "new-daemon" },
      }),
    );
    mockedSpurRequestJson.mockResolvedValue([]);
    const response = await listSessions(new NextRequest("http://localhost/api/sessions"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      sessions: [],
      lifecycleInstanceId: "new-daemon",
    });
    expect(mockedSpurRequestJson.mock.calls.map(([path]) => path)).toEqual([
      "/projects",
      "/backlog/available",
    ]);
  });

  it.each([undefined, "", "   ", "other-daemon"])(
    "GET /api/sessions rejects missing or mixed producing identity %s",
    async (instanceId) => {
      mockedSpurRequest.mockResolvedValue(
        new Response(JSON.stringify([sessionFixture()]), {
          headers: instanceId === undefined ? {} : { "x-spur-lifecycle-instance-id": instanceId },
        }),
      );
      mockedSpurRequestJson.mockResolvedValue([]);
      const response = await listSessions(new NextRequest("http://localhost/api/sessions"));
      expect(response.status).toBe(502);
    },
  );

  it("proxies scoped session pages without waiting for projects or backlog", async () => {
    const sessions = [sessionFixture()];
    const nextCursor = "next-page";
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify({ sessions, nextCursor }), {
        headers: { "x-spur-lifecycle-instance-id": sessions[0]!.lifecycle.instanceId },
      }),
    );
    const response = await listSessions(
      new NextRequest("http://localhost/api/sessions?project=api&scope=history&limit=3", {
        headers: { "x-spur-session-summary": "1" },
      }),
    );
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions?project=api&scope=history&limit=3&view=summary",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
    expect(response.headers.get("vary")).toContain("X-Spur-Session-Summary");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({ sessions, nextCursor });
  });

  it("keeps legacy and summary variants distinct at the same URL", async () => {
    const url = "http://localhost/api/sessions";
    const headers = { "x-spur-lifecycle-instance-id": "epoch" };
    mockedSpurRequest
      .mockResolvedValueOnce(new Response("[]", { headers }))
      .mockResolvedValueOnce(
        new Response('{"sessions":[],"nextCursor":"next","historyRevision":"v1"}', { headers }),
      );
    mockedSpurRequestJson.mockResolvedValue([]);
    const legacy = await listSessions(new NextRequest(url));
    const summary = await listSessions(
      new NextRequest(url, { headers: { "x-spur-session-summary": "1" } }),
    );
    for (const response of [legacy, summary]) {
      expect(response.headers.get("vary")).toBe("X-Spur-Session-Summary");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    await expect(legacy.json()).resolves.toHaveProperty("projects", []);
    await expect(summary.json()).resolves.toMatchObject({
      nextCursor: "next",
      historyRevision: "v1",
    });
  });

  it.each([
    [completeSession, "complete", { operationId: "click-1", scope: "desk", skipPrCheck: true }],
    [restoreSession, "restore", { operationId: "click-1", force: true, overrideTokenBudget: true }],
    [reopenSession, "reopen", { operationId: "click-1", force: true, overrideTokenBudget: true }],
  ] as const)(
    "%s forwards lifecycle correlation and existing options",
    async (route, action, body) => {
      mockedSpurRequest.mockResolvedValue(new Response("{}"));
      const response = await route(
        new NextRequest(`http://localhost/api/sessions/api-a1/${action}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );
      expect(response.status).toBe(200);
      expect(mockedSpurRequest).toHaveBeenCalledWith(
        `/sessions/api-a1/${action}`,
        expect.objectContaining({ body: JSON.stringify(body) }),
      );
    },
  );

  it.each([409, 503])("preserves lifecycle HTTP %s receipt and error payload", async (status) => {
    const payload = {
      code: status === 409 ? "session_lifecycle_conflict" : "session_lifecycle_snapshot_changed",
      error: "Lifecycle response changed",
      sessionIds: ["api-a1"],
      lifecycle: {
        instanceId: "daemon-test",
        revision: 2,
        operation: {
          operationId: "click-1",
          action: "complete",
          phase: "succeeded",
          targetIds: ["api-a1"],
          outcomes: [{ sessionId: "api-a1", phase: "succeeded" }],
        },
      },
    };
    mockedSpurRequest.mockResolvedValue(new Response(JSON.stringify(payload), { status }));
    const response = await completeSession(
      new NextRequest("http://localhost/api/sessions/api-a1/complete", {
        method: "POST",
        body: JSON.stringify({ operationId: "click-1" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual(payload);
  });

  it.each([completeSession, restoreSession, reopenSession])(
    "rejects malformed lifecycle request objects before forwarding",
    async (route) => {
      for (const body of ["{", "null", "[]"]) {
        const response = await route(
          new NextRequest("http://localhost/api/sessions/api-a1/action", {
            method: "POST",
            body,
          }),
          { params: Promise.resolve({ id: "api-a1" }) },
        );
        expect(response.status).toBe(400);
      }
      expect(mockedSpurRequest).not.toHaveBeenCalled();
    },
  );

  it("GET /api/sessions/:id URL-encodes the session id", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(sessionFixture({ id: "my/session 1" })), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await getSession(new Request("http://localhost:3000/api/sessions/my%2Fsession%201"), {
      params: Promise.resolve({ id: "my/session 1" }),
    });

    expect(mockedSpurRequest).toHaveBeenCalledWith("/sessions/my%2Fsession%201");
  });

  it("GET /api/sessions/:id/todo preserves typed daemon errors", async () => {
    const payload = {
      code: "todo_ledger_corrupt",
      sessionId: "my/session 1",
      error: "Ledger truncated",
      line: 2,
    };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    const response = await getSessionTodo(new Request("http://localhost"), {
      params: Promise.resolve({ id: "my/session 1" }),
    });
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual(payload);
    expect(mockedSpurRequest).toHaveBeenCalledWith("/sessions/my%2Fsession%201/todo");
  });

  it("GET /api/sessions/:id/todo rejects malformed successful daemon payloads", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify({ status: "resolved", items: [] }), { status: 200 }),
    );

    const response = await getSessionTodo(new Request("http://localhost"), {
      params: Promise.resolve({ id: "api-1" }),
    });

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid ToDo response from Spur daemon",
    });
  });

  // ── GET /api/sessions/:id/artifacts/:artifactId ────────────────────────

  it("GET /api/sessions/:id/artifacts/:artifactId keeps the daemon sandbox on html artifacts", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response("<h1>Report</h1>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-disposition": 'inline; filename="report.html"',
          "content-security-policy": "sandbox allow-scripts",
        },
      }),
    );

    const response = await getArtifact(
      new Request("http://localhost:3000/api/sessions/api-a1/artifacts/report.html"),
      { params: Promise.resolve({ id: "api-a1", artifactId: ["report.html"] }) },
    );

    expect(mockedSpurRequest).toHaveBeenCalledWith("/sessions/api-a1/artifacts/report.html");
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe('inline; filename="report.html"');
    expect(response.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
  });

  it("GET /api/sessions/:id/artifacts/:artifactId sandboxes html a daemon served without a CSP", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response("<h1>Report</h1>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );

    const response = await getArtifact(
      new Request("http://localhost:3000/api/sessions/api-a1/artifacts/report.html"),
      { params: Promise.resolve({ id: "api-a1", artifactId: ["report.html"] }) },
    );

    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts allow-forms allow-popups allow-modals",
    );
  });

  it("GET /api/sessions/:id/artifacts/:artifactId leaves non-html artifacts unsandboxed", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response("png-bytes", {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    const response = await getArtifact(
      new Request("http://localhost:3000/api/sessions/api-a1/artifacts/shot.png"),
      { params: Promise.resolve({ id: "api-a1", artifactId: ["shot.png"] }) },
    );

    expect(response.headers.get("content-security-policy")).toBeNull();
  });

  it("GET /api/sessions/:id/artifacts/:path forwards nested segments to the daemon", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response("# Spec", {
        status: 200,
        headers: { "content-type": "text/markdown; charset=utf-8" },
      }),
    );

    const response = await getArtifact(
      new Request("http://localhost:3000/api/sessions/api-a1/artifacts/design/design-spec.md"),
      { params: Promise.resolve({ id: "api-a1", artifactId: ["design", "design-spec.md"] }) },
    );

    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/artifacts/design/design-spec.md",
    );
    expect(response.status).toBe(200);
  });

  // ── POST /api/spawn ────────────────────────────────────────────────────

  it("POST /api/spawn returns 400 when projectId is missing", async () => {
    const response = await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({ prompt: "Do something" }),
      }),
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/spawn returns 400 when projectId is blank", async () => {
    const response = await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({ projectId: "   " }),
      }),
    );

    expect(response.status).toBe(400);
  });

  it("POST /api/spawn forwards optional fields: branch, planMode, steps, overrides, selfDestruct, mode", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    const response = await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({
          projectId: "api",
          prompt: "Do work",
          agent: "cursor",
          branch: "feat/new",
          planMode: true,
          steps: ["step 1", "  ", "step 2"],
          overrides: { worktree: true },
          selfDestruct: { enabled: true, conditions: "daemon trims this" },
          mode: "manager",
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/sessions/background",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(String(mockedSpurRequestJson.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({
      project: "api",
      prompt: "Do work",
      agent: "cursor",
      branch: "feat/new",
      planMode: true,
      selfDestruct: { enabled: true, conditions: "daemon trims this" },
      steps: ["step 1", "step 2"],
      overrides: { worktree: true },
      mode: "manager",
    });
  });

  it("POST /api/spawn omits mode when absent or blank", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    const response = await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "Do work", agent: "claude", mode: "  " }),
      }),
    );

    expect(response.status).toBe(201);
    const body = JSON.parse(String(mockedSpurRequestJson.mock.calls[0]?.[1]?.body));
    expect(body).not.toHaveProperty("mode");
  });

  it.each([
    ["acc-1", "acc-1"],
    [undefined, undefined],
  ])("POST /api/spawn forwards authAccountId %s", async (sent, forwarded) => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({
          projectId: "api",
          prompt: "Do work",
          agent: "codex",
          authAccountId: sent,
        }),
      }),
    );

    const body = JSON.parse(String(mockedSpurRequestJson.mock.calls[0]?.[1]?.body));
    expect(body.authAccountId).toBe(forwarded);
  });

  it("POST /api/spawn forwards explicit native authorization without discarding a conflict", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());
    for (const authAccountId of [undefined, null]) {
      await spawnSession(
        new NextRequest("http://localhost:3000/api/spawn", {
          method: "POST",
          body: JSON.stringify({
            projectId: "api",
            agent: "codex",
            useHostAuth: true,
            authAccountId,
          }),
        }),
      );
      const [path, init] = mockedSpurRequestJson.mock.lastCall ?? [];
      expect(path).toBe("/sessions/background");
      expect(JSON.parse(String(init?.body))).toEqual({
        project: "api",
        prompt: "",
        agent: "codex",
        useHostAuth: true,
        ...(authAccountId === null ? { authAccountId } : {}),
      });
    }
  });

  it("POST /api/spawn forwards reuseWorkspaceSessionId with overrides", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    const response = await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({
          projectId: "api",
          prompt: "Pair task",
          agent: "claude",
          reuseWorkspaceSessionId: " sess-a ",
          overrides: { worktree: true },
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(mockedSpurRequestJson).toHaveBeenCalledTimes(1);
    expect(mockedSpurRequestJson.mock.calls[0][0]).toBe("/sessions/background");
    const [, init] = mockedSpurRequestJson.mock.calls[0] as unknown as [string, { body?: string }];
    expect(JSON.parse(init.body ?? "{}")).toEqual({
      project: "api",
      prompt: "Pair task",
      agent: "claude",
      overrides: { worktree: true },
      reuseWorkspaceSessionId: "sess-a",
    });
  });

  it("POST /api/spawn filters out blank steps", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", steps: ["  ", "", "   "] }),
      }),
    );

    const body = JSON.parse(
      (mockedSpurRequestJson.mock.calls[0][1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body).not.toHaveProperty("steps");
  });

  it("POST /api/spawn omits empty overrides object", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", overrides: {} }),
      }),
    );

    const body = JSON.parse(
      (mockedSpurRequestJson.mock.calls[0][1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body).not.toHaveProperty("overrides");
  });

  it("POST /api/spawn preserves daemon validation status", async () => {
    mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("branch name is invalid", 400));

    const response = await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", branch: "!!bad" }),
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(payload.error).toBe("branch name is invalid");
  });

  it.each(["spawn_in_progress", "spawn_committed", "spawn_failed"])(
    "POST /api/spawn forwards spawn batch conflict code and sessionId for %s",
    async (code) => {
      mockedSpurRequestJson.mockRejectedValue(
        new SpurDaemonError("Session api-3 was already created", 409, {
          code,
          sessionId: "api-3",
          error: "Session api-3 was already created",
        }),
      );

      const response = await spawnSession(
        new NextRequest("http://localhost:3000/api/spawn", {
          method: "POST",
          body: JSON.stringify({ projectId: "api", prompt: "x" }),
        }),
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: "Session api-3 was already created",
        code,
        sessionId: "api-3",
      });
    },
  );

  it("POST /api/spawn forwards forceQuota and an account_cooldown payload unchanged", async () => {
    const cooldown = {
      code: "account_cooldown",
      error: "no account is ready outside the shared cooldown",
      provider: "claude",
      cooldownUntil: "2026-12-01T19:41:00Z",
    };
    mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError(cooldown.error, 409, cooldown));
    const response = await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "x", forceQuota: true }),
      }),
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(cooldown);
    expect(
      JSON.parse((mockedSpurRequestJson.mock.calls[0]?.[1] as { body: string }).body),
    ).toMatchObject({ forceQuota: true });
  });

  it("POST /api/sessions/:id/respawn forwards forceQuota and an account_cooldown payload", async () => {
    const cooldown = {
      code: "account_cooldown",
      error: "account quota exhausted; rotation unavailable",
      provider: "codex",
      cooldownUntil: null,
    };
    mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError(cooldown.error, 409, cooldown));
    const response = await respawnSession(
      new Request("http://localhost:3000/api/sessions/api-a1/respawn", {
        method: "POST",
        body: JSON.stringify({ forceQuota: true }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(cooldown);
    expect(JSON.parse((mockedSpurRequestJson.mock.calls[0]?.[1] as { body: string }).body)).toEqual(
      { forceQuota: true },
    );
  });

  it("POST /api/sessions/:id/send forwards forceQuota and a session_rate_limited payload", async () => {
    const limited = {
      code: "session_rate_limited",
      error: "Session api-a1 is rate limited",
      sessionId: "api-a1",
      resetAt: null,
    };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(limited), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );
    const response = await sendMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/send", {
        method: "POST",
        body: JSON.stringify({ message: "go", queue: false, forceQuota: true }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(limited);
    expect(
      JSON.parse((mockedSpurRequest.mock.calls[0]?.[1] as { body: string }).body),
    ).toMatchObject({ forceQuota: true });
  });

  it("POST /api/sessions/:id/send forwards cold prompt admission and its receipt", async () => {
    const receipt = { sessionId: "api-a1", queued: true };
    mockedSpurRequest.mockResolvedValue(Response.json(receipt));
    const response = await sendMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/send", {
        method: "POST",
        body: JSON.stringify({ message: " go ", queue: true, wakeIfStopped: true }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    await expect(response.json()).resolves.toEqual(receipt);
    expect(JSON.parse((mockedSpurRequest.mock.calls[0]?.[1] as { body: string }).body)).toEqual({
      message: "go",
      queue: true,
      wakeIfStopped: true,
    });
  });

  it("POST /api/sessions/:id/send rejects an invalid cold prompt flag before forwarding", async () => {
    const response = await sendMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/send", {
        method: "POST",
        body: JSON.stringify({ message: "go", wakeIfStopped: "true" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(response.status).toBe(400);
    expect(mockedSpurRequest).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/restore forwards forceQuota", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(sessionFixture({})), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await restoreSession(
      new Request("http://localhost:3000/api/sessions/api-a1/restore", {
        method: "POST",
        body: JSON.stringify({ forceQuota: true }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(JSON.parse((mockedSpurRequest.mock.calls[0]?.[1] as { body: string }).body)).toEqual({
      forceQuota: true,
    });
  });

  // ── POST /api/diagnose-update ────────────────────────────────────────────

  it("POST /api/diagnose-update returns 400 when target is missing", async () => {
    const response = await diagnoseUpdate(
      new NextRequest("http://localhost:3000/api/diagnose-update", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/diagnose-update returns 400 when target is blank", async () => {
    const response = await diagnoseUpdate(
      new NextRequest("http://localhost:3000/api/diagnose-update", {
        method: "POST",
        body: JSON.stringify({ target: "   " }),
      }),
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/diagnose-update forwards prompt to /shepherd/spawn", async () => {
    mockedSpurRequestJson.mockResolvedValue({
      disposition: "reused",
      session: sessionFixture({ project: "spur-shepherd" }),
    });

    const response = await diagnoseUpdate(
      new NextRequest("http://localhost:3000/api/diagnose-update", {
        method: "POST",
        body: JSON.stringify({ target: "1.5.0" }),
      }),
    );

    expect(response.status).toBe(201);
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/shepherd/spawn",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(
      (mockedSpurRequestJson.mock.calls[0][1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body.project).toBeUndefined();
    expect(body.agent).toBeUndefined();
    expect(body.prompt).toContain("1.5.0");
    expect(body.prompt).toContain("~/.spur/logs/install-and-restart.log");
    expect(body.reportDisposition).toBe(true);
  });

  it("POST /api/diagnose-update rejects an invalid daemon success body", async () => {
    mockedSpurRequestJson.mockResolvedValue({ id: "legacy-session-shape" });

    const response = await diagnoseUpdate(
      new NextRequest("http://localhost:3000/api/diagnose-update", {
        method: "POST",
        body: JSON.stringify({ target: "1.5.0" }),
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(502);
    expect(payload.error).toContain("invalid diagnostic-session response");
  });

  it("POST /api/diagnose-update preserves daemon error status", async () => {
    mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("daemon unavailable", 503));

    const response = await diagnoseUpdate(
      new NextRequest("http://localhost:3000/api/diagnose-update", {
        method: "POST",
        body: JSON.stringify({ target: "1.5.0" }),
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(503);
    expect(payload.error).toBe("daemon unavailable");
  });

  // ── POST /api/sessions/:id/send ────────────────────────────────────────

  it("POST /api/sessions/:id/send rejects empty messages", async () => {
    const response = await sendMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/send", {
        method: "POST",
        body: JSON.stringify({ message: "   " }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequest).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/send rejects body with no message and no attachments", async () => {
    const response = await sendMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/send", {
        method: "POST",
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
  });

  it("POST /api/sessions/:id/send accepts attachments with empty message", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const attachments = [{ name: "img.png", data: "base64data" }];

    const response = await sendMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/send", {
        method: "POST",
        body: JSON.stringify({ message: "", attachments }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/send",
      expect.objectContaining({
        body: JSON.stringify({ message: "", attachments }),
      }),
    );
  });

  it("POST /api/sessions/:id/wake forwards targeted message updates", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(sessionFixture({})), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await updateWakeMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/wake", {
        method: "POST",
        body: JSON.stringify({ target: "interval", message: "Updated wake" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/wake",
      expect.objectContaining({
        body: JSON.stringify({ target: "interval", message: "Updated wake" }),
      }),
    );
  });

  it("POST /api/sessions/:id/wake rejects blank and mixed update bodies", async () => {
    const blank = await updateWakeMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/wake", {
        method: "POST",
        body: JSON.stringify({ target: "interval", message: "   " }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(blank.status).toBe(400);
    expect(mockedSpurRequest).not.toHaveBeenCalled();

    const mixed = await updateWakeMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/wake", {
        method: "POST",
        body: JSON.stringify({ target: "interval", message: "Updated", intervalMs: 60_000 }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(mixed.status).toBe(400);
    expect(mockedSpurRequest).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/wake forwards targeted wake dispatch", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(sessionFixture({})), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await updateWakeMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/wake", {
        method: "POST",
        body: JSON.stringify({ target: "interval", dispatch: true }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/wake",
      expect.objectContaining({
        body: JSON.stringify({ target: "interval", dispatch: true }),
      }),
    );
  });

  it("POST /api/sessions/:id/wake rejects non-object JSON bodies", async () => {
    const response = await updateWakeMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/wake", {
        method: "POST",
        body: "null",
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(response.status).toBe(400);
    expect(mockedSpurRequest).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/wake passes through daemon 409 responses", async () => {
    const conflict = { error: 'Wake target "daily" not found for api-a1' };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(conflict), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await updateWakeMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/wake", {
        method: "POST",
        body: JSON.stringify({ target: "daily", message: "Updated wake" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(conflict);
  });

  it("send forwards a 409 rate-limited body and status verbatim", async () => {
    const conflict = { error: "Session api-a1 is rate limited" };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(conflict), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await sendMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/send", {
        method: "POST",
        body: JSON.stringify({ message: "hello" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(conflict);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/send",
      expect.objectContaining({ method: "POST" }),
    );
  });

  // ── POST /api/sessions/:id/queue/remove, .../queue/flush ────────────────

  it("POST /api/sessions/:id/queue/remove rejects an empty message", async () => {
    const response = await removeQueuedMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/queue/remove", {
        method: "POST",
        body: JSON.stringify({ message: "   " }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequest).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/queue/flush rejects a missing message", async () => {
    const response = await flushQueuedMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/queue/flush", {
        method: "POST",
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequest).not.toHaveBeenCalled();
  });

  it("queue/remove forwards a 404 (not queued) body and status verbatim", async () => {
    const notFound = { error: "Message not found in queue for api-a1" };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(notFound), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await removeQueuedMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/queue/remove", {
        method: "POST",
        body: JSON.stringify({ message: "gone" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual(notFound);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/queue/remove",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ message: "gone" }),
      }),
    );
  });

  it("queue/flush forwards a 409 (delivery in flight) body and status verbatim", async () => {
    const conflict = { error: "Delivery already in flight for api-a1" };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(conflict), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await flushQueuedMessage(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/queue/flush", {
        method: "POST",
        body: JSON.stringify({ message: "first" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(conflict);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/queue/flush",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ message: "first" }),
      }),
    );
  });

  // ── POST /api/sessions/:id/answer ──────────────────────────────────────

  it.each([["not json"], [JSON.stringify([1])], [JSON.stringify("text")], ["null"]])(
    "POST /api/sessions/:id/answer rejects the non-object body %s",
    async (body) => {
      const response = await answerQuestion(
        new NextRequest("http://localhost:3000/api/sessions/api-a1/answer", {
          method: "POST",
          body,
        }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );

      expect(response.status).toBe(400);
      expect(mockedSpurRequest).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ optionIndex: 2 }],
    [{ menuId: "toolu_1", optionIndex: 1 }],
    [{ requestId: "q-1", questionIndex: 0, value: "utc" }],
    [{ requestId: "q-1", questionIndex: 1, values: ["web", "cli"] }],
    [{ requestId: "q-1", questionIndex: 2, text: "Use UTC" }],
    [{ challenge: "c-1", decision: "approved" }],
    [{ challenge: "c-1", decision: "rejected" }],
  ])("POST /api/sessions/:id/answer proxies %j to the daemon verbatim", async (answer) => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await answerQuestion(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/answer", {
        method: "POST",
        body: JSON.stringify(answer),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/answer",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(answer),
      }),
    );
  });

  it("answer forwards a daemon 409 for a superseded request", async () => {
    const conflict = { error: "Question already answered or changed", code: "request_superseded" };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(conflict), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await answerQuestion(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/answer", {
        method: "POST",
        body: JSON.stringify({ requestId: "q-old", questionIndex: 0, value: "utc" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(conflict);
  });

  it("answer forwards a non-2xx status and body verbatim", async () => {
    const conflict = { error: "Session is not running: api-a1" };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(conflict), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await answerQuestion(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/answer", {
        method: "POST",
        body: JSON.stringify({ optionIndex: 0 }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual(conflict);
  });

  // ── POST /api/sessions/:id/tags ────────────────────────────────────────

  it("POST /api/sessions/:id/tags proxies tag changes to the daemon slots endpoint", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(sessionFixture()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await updateTags(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/tags", {
        method: "POST",
        body: JSON.stringify({ add: ["bug"], remove: ["docs"] }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/slots",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ tags: ["bug"], untags: ["docs"] }),
      }),
    );
  });

  it("POST /api/sessions/:id/tags rejects an empty change set", async () => {
    const response = await updateTags(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/tags", {
        method: "POST",
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
  });

  // ── POST /api/sessions/:id/title ───────────────────────────────────────

  it("POST /api/sessions/:id/title sends manual title updates", async () => {
    mockedSpurRequestJson.mockResolvedValue(
      sessionFixture({ slotUpdate: { titleResult: "updated" } }),
    );

    const response = await updateSessionTitle(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/title", {
        method: "POST",
        body: JSON.stringify({ title: "  Manual title  " }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/sessions/api-a1/slots",
      expect.objectContaining({
        body: JSON.stringify({ title: "Manual title", source: "manual" }),
      }),
    );
  });

  it("POST /api/sessions/:id/title sends manual title clears", async () => {
    mockedSpurRequestJson.mockResolvedValue(
      sessionFixture({ slotUpdate: { titleResult: "cleared" } }),
    );

    const response = await updateSessionTitle(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/title", {
        method: "POST",
        body: JSON.stringify({ title: null }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/sessions/api-a1/slots",
      expect.objectContaining({
        body: JSON.stringify({ clearTitle: true, source: "manual" }),
      }),
    );
  });

  it("POST /api/sessions/:id/title rejects invalid title bodies", async () => {
    const response = await updateSessionTitle(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/title", {
        method: "POST",
        body: JSON.stringify({ title: 42 }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/title rejects a whitespace-only title without calling the daemon (T3)", async () => {
    const response = await updateSessionTitle(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/title", {
        method: "POST",
        body: JSON.stringify({ title: "   " }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("title must not be empty");
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/title rejects a non-JSON body with 400, not 502", async () => {
    const response = await updateSessionTitle(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/title", {
        method: "POST",
        body: "not json",
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/title surfaces a daemon not-found as 404, not 502", async () => {
    mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("Session not found: api-a1", 404));

    const response = await updateSessionTitle(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/title", {
        method: "POST",
        body: JSON.stringify({ title: "New title" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(404);
  });

  it("POST /api/sessions/:id/title returns 409 when the daemon reports a blocked title result", async () => {
    mockedSpurRequestJson.mockResolvedValue(
      sessionFixture({
        slotUpdate: { titleResult: "blocked", message: "title editing unavailable" },
      }),
    );

    const response = await updateSessionTitle(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/title", {
        method: "POST",
        body: JSON.stringify({ title: "New title" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("title editing unavailable");
  });

  it("POST /api/sessions/:id/title succeeds against an older daemon reply with no slotUpdate", async () => {
    // A pre-skew daemon returns a plain SessionView (no slotUpdate field);
    // the write already happened, so this must not 502 or otherwise fail.
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    const response = await updateSessionTitle(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/title", {
        method: "POST",
        body: JSON.stringify({ title: "New title" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
  });

  // ── Lifecycle actions ──────────────────────────────────────────────────

  it("restore forwards explicit token budget approval", async () => {
    mockedSpurRequest.mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    const response = await restoreSession(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/restore", {
        method: "POST",
        body: JSON.stringify({ overrideTokenBudget: true }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/restore",
      expect.objectContaining({ body: JSON.stringify({ overrideTokenBudget: true }) }),
    );
  });

  it.each(["{", "null", "[]"])("restore rejects malformed approval body %s", async (body) => {
    const response = await restoreSession(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/restore", {
        method: "POST",
        body,
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(response.status).toBe(400);
    expect(mockedSpurRequest).not.toHaveBeenCalled();
  });

  it("POST lifecycle actions proxy to Spur daemon", async () => {
    mockedSpurRequestJson.mockResolvedValue({ ok: true });
    mockedSpurRequest.mockImplementation(async () => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const routes = [
      [markOpened, "opened"],
      [pauseSession, "pause"],
      [completeSession, "complete"],
      [killSession, "kill"],
      [restoreSession, "restore"],
      [reopenSession, "reopen"],
    ] as const;

    for (const [route, action] of routes) {
      const response = await route(
        new NextRequest(`http://localhost:3000/api/sessions/api-a1/${action}`, { method: "POST" }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );
      expect(response.status).toBe(200);
    }

    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/sessions/api-a1/opened",
      expect.objectContaining({ method: "POST" }),
    );
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/sessions/api-a1/pause",
      expect.objectContaining({ method: "POST" }),
    );
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/complete",
      expect.objectContaining({ method: "POST", body: JSON.stringify({}) }),
    );
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/kill",
      expect.objectContaining({ method: "POST", body: JSON.stringify({}) }),
    );
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/restore",
      expect.objectContaining({ method: "POST" }),
    );
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/reopen",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("reopen forwards a 409 not-reopenable conflict body and status verbatim", async () => {
    const conflict = { error: "Session api-a1 is running, not completed — use restore or respawn" };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(conflict), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await reopenSession(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/reopen", { method: "POST" }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(conflict);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/reopen",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("restore forwards a 409 not-restorable conflict body and status verbatim", async () => {
    const conflict = {
      code: "session_not_restorable",
      sessionId: "api-a1",
      reason: "Session api-a1 is not restorable",
      availableActions: ["force_kill", "respawn"],
    };
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(conflict), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await restoreSession(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/restore", { method: "POST" }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(conflict);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/restore",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("POST /api/spawn forwards the Take guard and tracker link to /sessions/background", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({
          projectId: "api",
          prompt: "Work on WEB-17",
          backlogUrl: "https://jira.example.com/browse/WEB-17",
          slots: { links: [{ label: "tracker", url: "https://jira.example.com/browse/WEB-17" }] },
        }),
      }),
    );

    const body = JSON.parse(
      (mockedSpurRequestJson.mock.calls[0][1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body.slots).toEqual({
      links: [{ label: "tracker", url: "https://jira.example.com/browse/WEB-17" }],
    });
    expect(body.backlogUrl).toBe("https://jira.example.com/browse/WEB-17");
  });

  it("POST /api/spawn omits slots when not provided", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    await spawnSession(
      new NextRequest("http://localhost:3000/api/spawn", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "hi" }),
      }),
    );

    const body = JSON.parse(
      (mockedSpurRequestJson.mock.calls[0][1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body).not.toHaveProperty("slots");
  });

  it("complete and kill forward PR actions and preserve daemon conflicts", async () => {
    const conflict = {
      code: "open_pr_action_required",
      sessionId: "api-a1",
      pr: {
        number: 42,
        title: "Fix checkout",
        url: "https://github.com/acme/api/pull/42",
      },
    };
    mockedSpurRequest.mockImplementation(async () => {
      return new Response(JSON.stringify(conflict), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    });

    const completeResponse = await completeSession(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/complete", {
        method: "POST",
        body: JSON.stringify({ prAction: "leave_open" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    const killResponse = await killSession(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/kill", {
        method: "POST",
        body: JSON.stringify({ force: true, prAction: "close" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(completeResponse.status).toBe(409);
    await expect(completeResponse.json()).resolves.toEqual(conflict);
    expect(killResponse.status).toBe(409);
    await expect(killResponse.json()).resolves.toEqual(conflict);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/complete",
      expect.objectContaining({
        body: JSON.stringify({ prAction: "leave_open" }),
      }),
    );
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/kill",
      expect.objectContaining({
        body: JSON.stringify({ force: true, prAction: "close" }),
      }),
    );
  });

  it("POST /api/sessions/:id/complete forwards desk scope to daemon", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify({ completedIds: ["api-a1"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await completeSession(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/complete", {
        method: "POST",
        body: JSON.stringify({ scope: "desk" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ completedIds: ["api-a1"] });
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/complete",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ scope: "desk" }),
      }),
    );
  });

  it("POST /api/sessions/:id/complete drops a ToDo override reason the daemon no longer takes", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(sessionFixture()), { status: 200 }),
    );
    await completeSession(
      new NextRequest("http://localhost/api/sessions/api-a1/complete", {
        method: "POST",
        body: JSON.stringify({ todoOverrideReason: "Operator accepted risk" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/complete",
      expect.objectContaining({ body: JSON.stringify({}) }),
    );
  });

  it("POST /api/sessions/:id/complete rejects invalid scope before proxying", async () => {
    const response = await completeSession(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/complete", {
        method: "POST",
        body: JSON.stringify({ scope: "project" }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid close scope" });
    expect(mockedSpurRequest).not.toHaveBeenCalled();
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/complete describes an untyped proxy failure as closing", async () => {
    mockedSpurRequest.mockRejectedValue("connection failed");
    const response = await completeSession(
      new NextRequest("http://localhost/api/sessions/api-a1/complete", { method: "POST" }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: "Failed to close Spur session" });
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/complete",
      expect.objectContaining({ method: "POST", body: JSON.stringify({}) }),
    );
  });

  it.each(["high", null, undefined])(
    "lifecycle proxies preserve reasoning intent %s",
    async (reasoningEffort) => {
      mockedSpurRequestJson.mockResolvedValue({ id: "api-a1" });
      for (const handler of [respawnSession, handoffSession]) {
        mockedSpurRequestJson.mockClear();
        await handler(
          new Request("http://localhost/api/sessions/api-a1", {
            method: "POST",
            body: JSON.stringify({ agent: "claude", reasoningEffort }),
          }),
          { params: Promise.resolve({ id: "api-a1" }) },
        );
        const init = mockedSpurRequestJson.mock.calls[0][1] as { body: string };
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (reasoningEffort === undefined) expect(body).not.toHaveProperty("reasoningEffort");
        else expect(body.reasoningEffort).toBe(reasoningEffort);
      }
    },
  );

  it("spawn proxy forwards explicit reasoning and rejects clear before daemon allocation", async () => {
    mockedSpurRequestJson.mockResolvedValue({ id: "api-a1" });
    const send = (reasoningEffort: string | null) =>
      spawnSession(
        new NextRequest("http://localhost/api/spawn", {
          method: "POST",
          body: JSON.stringify({ projectId: "p", prompt: "task", reasoningEffort }),
        }),
      );
    expect((await send("high")).status).toBe(201);
    expect(
      JSON.parse((mockedSpurRequestJson.mock.calls[0][1] as { body: string }).body).reasoningEffort,
    ).toBe("high");
    mockedSpurRequestJson.mockClear();
    expect((await send(null)).status).toBe(400);
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  // ── POST /api/sessions/:id/respawn ─────────────────────────────────────

  it.each([{ authAccountId: null }, { authAccountId: "acc-1" }, { useHostAuth: true }])(
    "POST /api/sessions/:id/respawn forwards account selection %o",
    async (choice) => {
      mockedSpurRequestJson.mockResolvedValue(sessionFixture());
      const response = await respawnSession(
        new Request("http://localhost:3000/api/sessions/api-a1/respawn", {
          method: "POST",
          body: JSON.stringify(choice),
        }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );
      expect(response.status).toBe(200);
      expect(JSON.parse(String(mockedSpurRequestJson.mock.lastCall?.[1]?.body))).toEqual(choice);
    },
  );

  it("POST /api/sessions/:id/respawn forwards terminateSessionId to daemon", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture({ id: "api-b2" }));

    const response = await respawnSession(
      new Request("http://localhost:3000/api/sessions/api-source/respawn", {
        method: "POST",
        body: JSON.stringify({ terminateSessionId: " api-caller " }),
      }),
      { params: Promise.resolve({ id: "api-source" }) },
    );

    expect(response.status).toBe(200);
    expect(JSON.parse((mockedSpurRequestJson.mock.calls[0]?.[1] as { body: string }).body)).toEqual(
      { terminateSessionId: "api-caller" },
    );
  });

  it("POST /api/sessions/:id/respawn drops invalid agent values", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture({ id: "api-b2" }));

    await respawnSession(
      new Request("http://localhost:3000/api/sessions/api-a1/respawn", {
        method: "POST",
        body: JSON.stringify({
          prompt: "Retry",
          agent: "not-an-agent",
        }),
      }),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    const body = JSON.parse(
      (mockedSpurRequestJson.mock.calls[0]?.[1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect("agent" in body).toBe(false);
    expect(body.prompt).toBe("Retry");
  });

  // ── POST /api/sessions/:id/handoff ─────────────────────────────────────

  it("POST /api/sessions/:id/handoff forwards agent, model, and notes", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture({ id: "api-b3", agent: "cursor" }));

    const response = await handoffSession(
      new Request("http://localhost:3000/api/sessions/api-source/handoff", {
        method: "POST",
        body: JSON.stringify({
          agent: "cursor",
          model: "codex-model-id",
          notes: "Continue UI polish",
        }),
      }),
      { params: Promise.resolve({ id: "api-source" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/sessions/api-source/handoff",
      expect.objectContaining({ method: "POST" }),
    );
    expect(JSON.parse((mockedSpurRequestJson.mock.calls[0]?.[1] as { body: string }).body)).toEqual(
      {
        agent: "cursor",
        model: "codex-model-id",
        notes: "Continue UI polish",
      },
    );
  });

  it("POST /api/sessions/:id/handoff requires agent", async () => {
    const response = await handoffSession(
      new Request("http://localhost:3000/api/sessions/api-source/handoff", {
        method: "POST",
        body: JSON.stringify({ notes: "missing agent" }),
      }),
      { params: Promise.resolve({ id: "api-source" }) },
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/handoff returns 502 on daemon error", async () => {
    mockedSpurRequestJson.mockRejectedValue(new Error("daemon unavailable"));

    const response = await handoffSession(
      new Request("http://localhost:3000/api/sessions/api-source/handoff", {
        method: "POST",
        body: JSON.stringify({ agent: "cursor" }),
      }),
      { params: Promise.resolve({ id: "api-source" }) },
    );

    expect(response.status).toBe(502);
  });

  // ── POST /api/sessions/:id/sidecars/:name/{start,stop} ────────────────

  it("POST /api/sessions/:id/sidecars/:name/start proxies to daemon", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(sessionFixture()), { status: 200 }),
    );

    const response = await startSidecar(
      new Request("http://localhost:3000/api/sessions/api-a1/sidecars/dev/start", {
        method: "POST",
      }),
      { params: Promise.resolve({ id: "api-a1", name: "dev" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/sidecars/dev/start",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("POST /api/sessions/:id/sidecars/:name/start forwards clearPort and status", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(
        JSON.stringify({
          code: "sidecar_port_busy",
          sidecarName: "dev",
          candidates: [
            {
              portId: "http",
              env: "SPUR_RESERVED_PORT_DEV",
              port: 3000,
            },
          ],
        }),
        { status: 409 },
      ),
    );

    const response = await startSidecar(
      new Request("http://localhost:3000/api/sessions/api-a1/sidecars/dev/start", {
        method: "POST",
        body: JSON.stringify({ clearPort: 3000 }),
      }),
      { params: Promise.resolve({ id: "api-a1", name: "dev" }) },
    );

    expect(response.status).toBe(409);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api-a1/sidecars/dev/start",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ clearPort: 3000 }),
      }),
    );
  });

  it("POST /api/sessions/:id/sidecars/:name/stop proxies to daemon", async () => {
    mockedSpurRequestJson.mockResolvedValue(sessionFixture());

    const response = await stopSidecar(
      new Request("http://localhost:3000/api/sessions/api-a1/sidecars/dev/stop", {
        method: "POST",
      }),
      { params: Promise.resolve({ id: "api-a1", name: "dev" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/sessions/api-a1/sidecars/dev/stop",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("POST /api/sessions/:id/sidecars/:name/start URL-encodes ids", async () => {
    mockedSpurRequest.mockResolvedValue(
      new Response(JSON.stringify(sessionFixture({ id: "api/a 1" })), { status: 200 }),
    );

    await startSidecar(
      new Request("http://localhost:3000/api/sessions/api%2Fa%201/sidecars/dev%2Fui/start", {
        method: "POST",
      }),
      { params: Promise.resolve({ id: "api/a 1", name: "dev/ui" }) },
    );

    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/sessions/api%2Fa%201/sidecars/dev%2Fui/start",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("POST /api/sessions/:id/sidecars/:name/stop returns 502 on daemon error", async () => {
    mockedSpurRequestJson.mockRejectedValue(new Error("Cannot stop sidecar"));

    const response = await stopSidecar(
      new Request("http://localhost:3000/api/sessions/api-a1/sidecars/dev/stop", {
        method: "POST",
      }),
      { params: Promise.resolve({ id: "api-a1", name: "dev" }) },
    );

    expect(response.status).toBe(502);
  });

  // ── GET /api/sessions/:id/logs ─────────────────────────────────────────

  it("GET /api/sessions/:id/logs returns logs from daemon", async () => {
    const logs = [{ line: "Starting..." }, { line: "Done" }];
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => logs,
      text: async () => JSON.stringify(logs),
    } as unknown as Response);

    const response = await getSessionLogs(
      new Request("http://localhost:3000/api/sessions/api-a1/logs"),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toEqual(logs);
    expect(mockedSpurRequest).toHaveBeenCalledWith("/sessions/api-a1/logs");
  });

  it("GET /api/sessions/:id/logs passes non-ok daemon status through", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => "not found",
    } as unknown as Response);

    const response = await getSessionLogs(
      new Request("http://localhost:3000/api/sessions/bad/logs"),
      { params: Promise.resolve({ id: "bad" }) },
    );

    expect(response.status).toBe(404);
  });

  it("GET /api/sessions/:id/logs returns 502 on network error", async () => {
    mockedSpurRequest.mockRejectedValue(new Error("Network timeout"));

    const response = await getSessionLogs(
      new Request("http://localhost:3000/api/sessions/api-a1/logs"),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(502);
    expect(payload.error).toBe("Network timeout");
  });

  // ── POST /api/preflight ────────────────────────────────────────────────

  it("allocates a server-owned preflight batch before paid preview", async () => {
    mockedSpurRequestJson.mockResolvedValue({ preflightBatchId: "server-id" });
    const response = await allocatePreflight(
      new NextRequest("http://localhost/api/projects/api/preflight-batches", { method: "POST" }),
      { params: Promise.resolve({ id: "api" }) },
    );
    expect(await response.json()).toEqual({ preflightBatchId: "server-id" });
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/projects/api/preflight-batches",
      expect.objectContaining({ method: "POST", body: undefined }),
    );
  });

  it("POST /api/preflight returns suggested branch", async () => {
    mockedSpurRequestJson.mockResolvedValue({ branch: "feature/my-fix" });

    const response = await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "Fix the bug" }),
      }),
    );
    const payload = (await response.json()) as { branch: string };

    expect(response.status).toBe(200);
    expect(payload.branch).toBe("feature/my-fix");
    expect(mockedSpurRequestJson).toHaveBeenCalledWith(
      "/projects/api/preflight",
      expect.objectContaining({
        body: JSON.stringify({ project: "api", prompt: "Fix the bug" }),
      }),
    );
  });

  it.each([null, "saved-work"])(
    "POST /api/preflight forwards account %s",
    async (authAccountId) => {
      mockedSpurRequestJson.mockResolvedValue({ branch: null });
      await runPreflight(
        new NextRequest("http://localhost:3000/api/preflight", {
          method: "POST",
          body: JSON.stringify({ projectId: "api", prompt: "Check the branch", authAccountId }),
        }),
      );
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/projects/api/preflight",
        expect.objectContaining({
          body: JSON.stringify({ project: "api", prompt: "Check the branch", authAccountId }),
        }),
      );
    },
  );

  it("POST /api/preflight returns 400 when projectId missing", async () => {
    const response = await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({ prompt: "Fix it" }),
      }),
    );

    expect(response.status).toBe(400);
    expect(mockedSpurRequestJson).not.toHaveBeenCalled();
  });

  it("POST /api/preflight returns 400 when prompt is missing", async () => {
    const response = await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({ projectId: "api" }),
      }),
    );

    expect(response.status).toBe(400);
  });

  it("POST /api/preflight returns 400 when prompt is blank", async () => {
    const response = await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "   " }),
      }),
    );

    expect(response.status).toBe(400);
  });

  it("POST /api/preflight forwards agent and overrides when provided", async () => {
    mockedSpurRequestJson.mockResolvedValue({ branch: null });

    await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({
          projectId: "api",
          prompt: "Do work",
          agent: "cursor",
          overrides: { worktree: true },
        }),
      }),
    );

    const body = JSON.parse(
      (mockedSpurRequestJson.mock.calls[0][1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body).toMatchObject({ agent: "cursor", overrides: { worktree: true } });
  });

  it("POST /api/preflight returns 502 on daemon error", async () => {
    mockedSpurRequestJson.mockRejectedValue(new Error("Preflight failed"));

    const response = await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "Fix it" }),
      }),
    );

    expect(response.status).toBe(502);
  });

  it("POST /api/preflight keeps paid usage on a daemon failure", async () => {
    const usage = {
      status: "unknown",
      attemptCount: 1,
      unknownAttemptCount: 1,
      providerIterationCount: 0,
    };
    mockedSpurRequestJson.mockRejectedValue(
      new SpurDaemonError("Pre-flight token usage is unknown", 409, {
        error: "Pre-flight token usage is unknown",
        preflightBatchId: "4c39ea91-df66-427f-b4ef-7b44fe7f6479",
        preflightTokenUsageView: usage,
      }),
    );

    const response = await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "Fix it" }),
      }),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Pre-flight token usage is unknown",
      preflightBatchId: "4c39ea91-df66-427f-b4ef-7b44fe7f6479",
      preflightTokenUsageView: usage,
    });
  });

  it("POST /api/preflight treats rejected branch suggestions as no suggestion", async () => {
    mockedSpurRequestJson.mockRejectedValue(
      new Error('preflight branch "bad-name" must match ^feature/[a-z]+(-[a-z]+){0,3}$'),
    );

    const response = await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "Fix it" }),
      }),
    );
    const payload = (await response.json()) as { branch: string | null };

    expect(response.status).toBe(200);
    expect(payload.branch).toBeNull();
  });

  it("POST /api/preflight forwards spawn batch conflict code and sessionId", async () => {
    mockedSpurRequestJson.mockRejectedValue(
      new SpurDaemonError("Session api-3 was already created", 409, {
        code: "spawn_committed",
        sessionId: "api-3",
        error: "Session api-3 was already created",
      }),
    );

    const response = await runPreflight(
      new NextRequest("http://localhost:3000/api/preflight", {
        method: "POST",
        body: JSON.stringify({ projectId: "api", prompt: "Fix it", preflightBatchId: "batch-1" }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "Session api-3 was already created",
      code: "spawn_committed",
      sessionId: "api-3",
    });
  });

  // ── GET /api/runtime/voice ─────────────────────────────────────────────

  it("GET /api/runtime/voice returns availability from server-side voice checks", async () => {
    mockedReadVoiceStatus.mockResolvedValue({
      available: true,
      provider: "whisper_cpp",
      model: "base",
      modelPath: "/models/ggml-base.en.bin",
      language: "auto",
    });

    const response = await runtimeVoiceStatus();
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toEqual({
      available: true,
      provider: "whisper_cpp",
      model: "base",
      modelPath: "/models/ggml-base.en.bin",
      language: "auto",
    });
  });

  it("GET /api/runtime/voice returns unavailable when voice is not configured", async () => {
    mockedReadVoiceStatus.mockResolvedValue({ available: false });

    const response = await runtimeVoiceStatus();
    const payload = (await response.json()) as { available: boolean };

    expect(response.status).toBe(200);
    expect(payload.available).toBe(false);
  });

  // ── POST /api/runtime/voice/transcribe ─────────────────────────────────

  it("POST /api/runtime/voice/transcribe validates audio and returns transcription", async () => {
    mockedTranscribeAudio.mockResolvedValue({
      text: "Fix the flaky test",
      provider: "whisper_cpp",
      model: "base",
      language: "auto",
      modelPath: "/models/ggml-base.en.bin",
    });

    const formData = new FormData();
    formData.append("audio", new File(["audio-bytes"], "voice.webm", { type: "audio/webm" }));

    const response = await transcribeVoice(
      new Request("http://localhost:3000/api/runtime/voice/transcribe", {
        method: "POST",
        body: formData,
      }),
    );
    const payload = (await response.json()) as {
      text: string;
      provider: string;
      model: string;
      language: string;
      modelPath?: string;
    };

    expect(response.status).toBe(200);
    expect(payload).toEqual({
      text: "Fix the flaky test",
      provider: "whisper_cpp",
      model: "base",
      language: "auto",
      modelPath: "/models/ggml-base.en.bin",
    });
    expect(mockedTranscribeAudio).toHaveBeenCalledWith(expect.any(Buffer), "voice.webm");
  });

  it("GET /api/runtime/resources returns metrics on linux after the first CPU baseline request", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    let cpuReads = 0;
    mockedReadFile.mockImplementation(async (path: string) => {
      if (path === "/proc/stat") {
        cpuReads += 1;
        return cpuReads === 1
          ? "cpu  100 0 100 800 0 0 0 0 0 0\n"
          : "cpu  200 0 200 1200 0 0 0 0 0 0\n";
      }
      if (path === "/proc/meminfo") {
        return "MemTotal:       1000 kB\nMemAvailable:    250 kB\n";
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    mockedStatfs.mockResolvedValue({
      blocks: 1000,
      bavail: 250,
    } as Awaited<ReturnType<typeof statfs>>);

    const firstResponse = await runtimeResources();
    expect(firstResponse.status).toBe(200);
    expect(await firstResponse.json()).toEqual({ available: false });

    const secondResponse = await runtimeResources();
    const secondPayload = (await secondResponse.json()) as {
      available: boolean;
      cpuPercent?: number;
      memoryPercent?: number;
      diskPercent?: number;
    };

    expect(secondResponse.status).toBe(200);
    expect(secondPayload).toEqual({
      available: true,
      cpuPercent: 33,
      memoryPercent: 75,
      diskPercent: 75,
    });
    expect(cpuReads).toBe(2);
    expect(mockedSpurRequestJson).not.toHaveBeenCalledWith("/projects");
  });

  it("GET /api/runtime/resources returns available:false on unsupported platforms and read errors", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const unsupported = await runtimeResources();
    expect(unsupported.status).toBe(200);
    expect(await unsupported.json()).toEqual({ available: false });

    Object.defineProperty(process, "platform", { value: "linux" });
    mockedReadFile.mockRejectedValue(new Error("read failed"));
    const errored = await runtimeResources();
    expect(errored.status).toBe(200);
    expect(await errored.json()).toEqual({ available: false });
    expect(mockedSpurRequestJson).not.toHaveBeenCalledWith("/projects");
  });

  it("POST /api/runtime/voice/transcribe returns 400 when audio field is absent", async () => {
    const response = await transcribeVoice(
      new Request("http://localhost:3000/api/runtime/voice/transcribe", {
        method: "POST",
        body: new FormData(),
      }),
    );

    expect(response.status).toBe(400);
    expect(mockedTranscribeAudio).not.toHaveBeenCalled();
  });

  it("POST /api/runtime/voice/transcribe returns 400 when audio is a string not a file", async () => {
    const formData = new FormData();
    formData.append("audio", "not-a-file");

    const response = await transcribeVoice(
      new Request("http://localhost:3000/api/runtime/voice/transcribe", {
        method: "POST",
        body: formData,
      }),
    );

    expect(response.status).toBe(400);
  });

  it("POST /api/runtime/voice/transcribe returns 502 on transcription error", async () => {
    mockedTranscribeAudio.mockRejectedValue(new Error("Whisper failed"));

    const formData = new FormData();
    formData.append("audio", new File(["bytes"], "rec.webm", { type: "audio/webm" }));

    const response = await transcribeVoice(
      new Request("http://localhost:3000/api/runtime/voice/transcribe", {
        method: "POST",
        body: formData,
      }),
    );

    expect(response.status).toBe(502);
  });

  // ── GET /api/sessions/:id/conversation ────────────────────────────────

  it("GET /api/sessions/:id/conversation returns conversation payload from daemon", async () => {
    const conversation = { messages: [{ role: "user", content: "hi" }] };
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => conversation,
      text: async () => JSON.stringify(conversation),
    } as unknown as Response);

    const response = await getSessionConversation(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/conversation"),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toEqual(conversation);
    expect(mockedSpurRequest).toHaveBeenCalledWith("/sessions/api-a1/conversation");
  });

  it("GET /api/sessions/:id/conversation forwards the from query param", async () => {
    const conversation = { messages: [], entries: [], startIndex: 120, totalEntries: 500 };
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => conversation,
      text: async () => JSON.stringify(conversation),
    } as unknown as Response);

    await getSessionConversation(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/conversation?from=120"),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(mockedSpurRequest).toHaveBeenCalledWith("/sessions/api-a1/conversation?from=120");
  });

  it("GET /api/sessions/:id/conversation omits the from param when absent", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => "{}",
    } as unknown as Response);

    await getSessionConversation(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/conversation"),
      { params: Promise.resolve({ id: "api-a1" }) },
    );

    expect(mockedSpurRequest).toHaveBeenCalledWith("/sessions/api-a1/conversation");
  });

  it("GET /api/sessions/:id/conversation passes non-ok daemon status through", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => "not found",
    } as unknown as Response);

    const response = await getSessionConversation(
      new NextRequest("http://localhost:3000/api/sessions/missing/conversation"),
      { params: Promise.resolve({ id: "missing" }) },
    );

    expect(response.status).toBe(404);
  });

  it("GET /api/sessions/:id/conversation returns 502 on network error", async () => {
    mockedSpurRequest.mockRejectedValue(new Error("daemon down"));

    const response = await getSessionConversation(
      new NextRequest("http://localhost:3000/api/sessions/api-a1/conversation"),
      { params: Promise.resolve({ id: "api-a1" }) },
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(502);
    expect(payload.error).toBe("daemon down");
  });

  // ── DELETE /api/projects/:id ──────────────────────────────────────────

  it("DELETE /api/projects/:id proxies to daemon", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ deleted: true }),
    } as unknown as Response);

    const response = await deleteProject(
      new Request("http://localhost:3000/api/projects/proj-1", { method: "DELETE" }),
      { params: Promise.resolve({ id: "proj-1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith("/projects/proj-1", { method: "DELETE" });
  });

  it("DELETE /api/projects/:id surfaces upstream errors", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: "not found" }),
    } as unknown as Response);

    const response = await deleteProject(
      new Request("http://localhost:3000/api/projects/missing", { method: "DELETE" }),
      { params: Promise.resolve({ id: "missing" }) },
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(404);
    expect(payload.error).toBe("not found");
  });

  it("DELETE /api/projects/:id returns 502 when a successful daemon response is invalid JSON", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => "deleted",
    } as unknown as Response);

    const response = await deleteProject(
      new Request("http://localhost:3000/api/projects/proj-1", { method: "DELETE" }),
      { params: Promise.resolve({ id: "proj-1" }) },
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(502);
    expect(payload.error).toBe("Spur daemon returned invalid JSON");
  });

  it("PATCH /api/projects/:id proxies to daemon", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: "stub",
          entry: { id: "stub", name: "Stub Two" },
          projects: [],
        }),
    } as unknown as Response);

    const response = await updateProject(
      new Request("http://localhost:3000/api/projects/stub", {
        method: "PATCH",
        body: JSON.stringify({ displayName: "Stub Two", prefix: "stub2", path: "/tmp/stub" }),
      }),
      { params: Promise.resolve({ id: "stub" }) },
    );

    expect(response.status).toBe(200);
    expect(mockedSpurRequest).toHaveBeenCalledWith(
      "/projects/stub",
      expect.objectContaining({ method: "PATCH" }),
    );
  });

  it("PATCH /api/projects/:id returns 502 when a successful daemon response is invalid JSON", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => "updated",
    } as unknown as Response);

    const response = await updateProject(
      new Request("http://localhost:3000/api/projects/stub", {
        method: "PATCH",
        body: JSON.stringify({ displayName: "Stub Two", prefix: "stub2", path: "/tmp/stub" }),
      }),
      { params: Promise.resolve({ id: "stub" }) },
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(502);
    expect(payload.error).toBe("Spur daemon returned invalid JSON");
  });

  // ── POST /api/projects ────────────────────────────────────────────────

  it("POST /api/projects returns 201 on a valid body", async () => {
    mockedSpurRequest.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "proj-1" }),
    } as unknown as Response);

    const response = await createProject(
      new NextRequest("http://localhost:3000/api/projects", {
        method: "POST",
        body: JSON.stringify({ id: "proj-1", root: "/tmp/proj-1" }),
      }),
    );

    expect(response.status).toBe(201);
  });

  it("POST /api/projects returns 400 on invalid JSON", async () => {
    const response = await createProject(
      new NextRequest("http://localhost:3000/api/projects", {
        method: "POST",
        body: "not-json",
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(payload.error).toBe("Invalid JSON body");
  });

  it("POST /api/projects returns 502 on daemon error", async () => {
    mockedSpurRequest.mockRejectedValue(new Error("boom"));

    const response = await createProject(
      new NextRequest("http://localhost:3000/api/projects", {
        method: "POST",
        body: JSON.stringify({ id: "proj-1", root: "/tmp/proj-1" }),
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(502);
    expect(payload.error).toBe("boom");
  });

  // ── GET /api/pr-status ─────────────────────────────────────────────────

  describe("GET /api/github-status", () => {
    const fetchMock = vi.fn();

    beforeEach(() => {
      resetGitHubStatusForTests();
      vi.stubGlobal("fetch", fetchMock);
      fetchMock.mockReset();
      process.env["GITHUB_TOKEN"] = "test-token";
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env["GITHUB_TOKEN"];
    });

    it("returns a healthy payload with the request timestamp", async () => {
      fetchMock.mockResolvedValue(ghOk());

      const response = await getGitHubStatus(
        new NextRequest("http://localhost:3000/api/github-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        requestedAt: string;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(true);
      expect(payload.configured).toBe(true);
      expect(payload.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/user",
        expect.objectContaining({ method: "GET", cache: "no-store" }),
      );
    });

    it("returns an error payload when GitHub responds with an error", async () => {
      fetchMock.mockResolvedValue(ghErr(503));

      const response = await getGitHubStatus(
        new NextRequest("http://localhost:3000/api/github-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        error: string;
        requestedAt: string;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(false);
      expect(payload.configured).toBe(true);
      expect(payload.error).toBe("GitHub API 503");
      expect(payload.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it("does not convert a normal GitHub error into a rate-limit error when headers are present", async () => {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: new Headers({
          "x-ratelimit-reset": String(Math.floor((Date.now() + 30_000) / 1000)),
          "x-ratelimit-remaining": "4999",
        }),
        json: async () => ({ message: "upstream unavailable" }),
        text: async () => JSON.stringify({ message: "upstream unavailable" }),
      });

      const response = await getGitHubStatus(
        new NextRequest("http://localhost:3000/api/github-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        error: string;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(false);
      expect(payload.configured).toBe(true);
      expect(payload.error).toBe("upstream unavailable");
    });

    it("returns an auth error payload when no GitHub token is available", async () => {
      delete process.env["GITHUB_TOKEN"];

      const response = await getGitHubStatus(
        new NextRequest("http://localhost:3000/api/github-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        error: string;
        requestedAt: null;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(false);
      expect(payload.configured).toBe(false);
      expect(payload.error).toBe("GitHub auth unavailable");
      expect(payload.requestedAt).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns a network error payload when the request throws", async () => {
      fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));

      const response = await getGitHubStatus(
        new NextRequest("http://localhost:3000/api/github-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        error: string;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(false);
      expect(payload.configured).toBe(true);
      expect(payload.error).toBe("ECONNREFUSED");
    });

    it("returns cached results for repeated requests", async () => {
      fetchMock.mockResolvedValue(ghOk());

      await getGitHubStatus(new NextRequest("http://localhost:3000/api/github-status"));
      const response = await getGitHubStatus(
        new NextRequest("http://localhost:3000/api/github-status"),
      );
      const payload = (await response.json()) as { ok: boolean; configured: boolean };

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(payload.ok).toBe(true);
      expect(payload.configured).toBe(true);
    });
  });

  describe("GET /api/gitlab-status", () => {
    const fetchMock = vi.fn();

    beforeEach(() => {
      resetGitLabStatusForTests();
      vi.stubGlobal("fetch", fetchMock);
      fetchMock.mockReset();
      process.env["GITLAB_TOKEN"] = "test-token";
      delete process.env["GLAB_TOKEN"];
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env["GITLAB_TOKEN"];
      delete process.env["GLAB_TOKEN"];
    });

    it("returns a healthy payload with the request timestamp", async () => {
      fetchMock.mockResolvedValue(ghOk());

      const response = await getGitLabStatus(
        new NextRequest("http://localhost:3000/api/gitlab-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        requestedAt: string;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(true);
      expect(payload.configured).toBe(true);
      expect(payload.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://gitlab.com/api/v4/user",
        expect.objectContaining({ method: "GET", cache: "no-store" }),
      );
    });

    it("returns an error payload when GitLab responds with an error", async () => {
      fetchMock.mockResolvedValue(ghErr(503));

      const response = await getGitLabStatus(
        new NextRequest("http://localhost:3000/api/gitlab-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        error: string;
        requestedAt: string;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(false);
      expect(payload.configured).toBe(true);
      expect(payload.error).toBe("GitLab API 503");
      expect(payload.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it("returns an auth error payload when no GitLab token is available", async () => {
      delete process.env["GITLAB_TOKEN"];
      delete process.env["GLAB_TOKEN"];

      const response = await getGitLabStatus(
        new NextRequest("http://localhost:3000/api/gitlab-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        error: string;
        requestedAt: null;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(false);
      expect(payload.configured).toBe(false);
      expect(payload.error).toBe("GitLab auth unavailable");
      expect(payload.requestedAt).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns a network error payload when the request throws", async () => {
      fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));

      const response = await getGitLabStatus(
        new NextRequest("http://localhost:3000/api/gitlab-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        error: string;
        configured: boolean;
      };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(false);
      expect(payload.configured).toBe(true);
      expect(payload.error).toBe("ECONNREFUSED");
    });

    it("returns cached results for repeated requests", async () => {
      fetchMock.mockResolvedValue(ghOk());

      await getGitLabStatus(new NextRequest("http://localhost:3000/api/gitlab-status"));
      const response = await getGitLabStatus(
        new NextRequest("http://localhost:3000/api/gitlab-status"),
      );
      const payload = (await response.json()) as { ok: boolean; configured: boolean };

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(payload.ok).toBe(true);
      expect(payload.configured).toBe(true);
    });

    it("uses glab config get fallback when env tokens are unset", async () => {
      delete process.env["GITLAB_TOKEN"];
      delete process.env["GLAB_TOKEN"];
      resetGitLabApiStateForTests();
      vi.mocked(execFileSync).mockImplementationOnce(((cmd: string, args: readonly string[]) => {
        expect(cmd).toBe("glab");
        expect(args).toEqual(["config", "get", "--host", "gitlab.com", "token"]);
        return "glpat-test\n";
      }) as unknown as typeof execFileSync);
      fetchMock.mockResolvedValue(ghOk());

      const response = await getGitLabStatus(
        new NextRequest("http://localhost:3000/api/gitlab-status"),
      );
      const payload = (await response.json()) as { ok: boolean; configured: boolean };

      expect(payload.ok).toBe(true);
      expect(payload.configured).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
      expect(init.headers["private-token"]).toBe("glpat-test");
    });

    it("treats empty glab output as missing token", async () => {
      delete process.env["GITLAB_TOKEN"];
      delete process.env["GLAB_TOKEN"];
      resetGitLabApiStateForTests();
      vi.mocked(execFileSync).mockImplementationOnce((() => "") as unknown as typeof execFileSync);

      const response = await getGitLabStatus(
        new NextRequest("http://localhost:3000/api/gitlab-status"),
      );
      const payload = (await response.json()) as {
        ok: boolean;
        error: string;
        requestedAt: null;
        configured: boolean;
      };

      expect(payload.ok).toBe(false);
      expect(payload.configured).toBe(false);
      expect(payload.error).toBe("GitLab auth unavailable");
      expect(payload.requestedAt).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("GET /api/pr-status", () => {
    const fetchMock = vi.fn();

    // Use a counter to generate unique PR numbers, avoiding module-level cache hits
    let prCounter = 1000;
    function nextPrUrl() {
      return `https://github.com/owner/repo/pull/${prCounter++}`;
    }

    beforeEach(() => {
      vi.stubGlobal("fetch", fetchMock);
      fetchMock.mockReset();
      process.env["GITHUB_TOKEN"] = "test-token";
      const reset = (globalThis as Record<string, unknown>)["__spurResetPrStatusCache"];
      if (typeof reset === "function") (reset as () => void)();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env["GITHUB_TOKEN"];
      delete process.env["GITLAB_TOKEN"];
    });

    function makePrGql(overrides: Record<string, unknown> = {}) {
      return {
        data: {
          repository: {
            pullRequest: {
              state: "OPEN",
              isDraft: false,
              merged: false,
              mergeable: null,
              mergeStateStatus: null,
              reviewDecision: null,
              reviewThreads: { nodes: [] },
              commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
              ...overrides,
            },
          },
        },
      };
    }

    it("returns 400 when url param is missing", async () => {
      const response = await getPrStatus(new NextRequest("http://localhost:3000/api/pr-status"));
      expect(response.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns 400 for a non-review URL", async () => {
      const response = await getPrStatus(
        new NextRequest(
          "http://localhost:3000/api/pr-status?url=https://gitlab.com/foo/bar/issues/1",
        ),
      );
      expect(response.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns GitLab MR status when given a GitLab merge request URL", async () => {
      process.env["GITLAB_TOKEN"] = "gitlab-token";
      fetchMock
        .mockResolvedValueOnce(
          ghOk({
            state: "opened",
            draft: false,
            merged_at: null,
          }),
        )
        .mockResolvedValueOnce(
          ghOk([
            { notes: [{ resolvable: true, resolved: false }] },
            { notes: [{ resolvable: true, resolved: true }] },
          ]),
        )
        .mockResolvedValueOnce(ghOk([{ status: "running" }]));

      const response = await getPrStatus(
        new NextRequest(
          "http://localhost:3000/api/pr-status?url=https://gitlab.com/acme/api/-/merge_requests/42",
        ),
      );
      const payload = (await response.json()) as {
        state: string;
        ciStatus: string | null;
        totalThreads: number;
        unresolvedThreads: number;
      };

      expect(response.status).toBe(200);
      expect(payload).toMatchObject({
        state: "open",
        ciStatus: "pending",
        totalThreads: 2,
        unresolvedThreads: 1,
        stale: false,
      });
      expect(typeof payload.fetchedAt).toBe("number");
    });

    it("returns closed state for a closed draft GitLab MR (closed outranks draft)", async () => {
      process.env["GITLAB_TOKEN"] = "gitlab-token";
      fetchMock
        .mockResolvedValueOnce(
          ghOk({
            state: "closed",
            draft: true,
            merged_at: null,
          }),
        )
        .mockResolvedValueOnce(ghOk([]))
        .mockResolvedValueOnce(ghOk([]));

      const response = await getPrStatus(
        new NextRequest(
          "http://localhost:3000/api/pr-status?url=https://gitlab.com/acme/api/-/merge_requests/43",
        ),
      );
      const payload = (await response.json()) as { state: string };

      expect(response.status).toBe(200);
      expect(payload.state).toBe("closed");
    });

    it("returns merged state for a merged draft GitLab MR (merged outranks draft and closed)", async () => {
      process.env["GITLAB_TOKEN"] = "gitlab-token";
      fetchMock
        .mockResolvedValueOnce(
          ghOk({
            state: "closed",
            draft: true,
            merged_at: "2026-01-01T00:00:00Z",
          }),
        )
        .mockResolvedValueOnce(ghOk([]))
        .mockResolvedValueOnce(ghOk([]));

      const response = await getPrStatus(
        new NextRequest(
          "http://localhost:3000/api/pr-status?url=https://gitlab.com/acme/api/-/merge_requests/44",
        ),
      );
      const payload = (await response.json()) as { state: string };

      expect(response.status).toBe(200);
      expect(payload.state).toBe("merged");
    });

    it("returns draft state for an open draft GitLab MR", async () => {
      process.env["GITLAB_TOKEN"] = "gitlab-token";
      fetchMock
        .mockResolvedValueOnce(
          ghOk({
            state: "opened",
            draft: true,
            merged_at: null,
          }),
        )
        .mockResolvedValueOnce(ghOk([]))
        .mockResolvedValueOnce(ghOk([]));

      const response = await getPrStatus(
        new NextRequest(
          "http://localhost:3000/api/pr-status?url=https://gitlab.com/acme/api/-/merge_requests/45",
        ),
      );
      const payload = (await response.json()) as { state: string };

      expect(response.status).toBe(200);
      expect(payload.state).toBe("draft");
    });

    it("returns 400 for a GitHub URL without a PR number", async () => {
      const response = await getPrStatus(
        new NextRequest("http://localhost:3000/api/pr-status?url=https://github.com/owner/repo"),
      );
      expect(response.status).toBe(400);
    });

    it("returns open state for an open non-draft PR", async () => {
      fetchMock.mockResolvedValue(ghOk(makePrGql()));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: string; ciStatus: null };

      expect(response.status).toBe(200);
      expect(payload.state).toBe("open");
      expect(payload.ciStatus).toBeNull();
      expect(payload.canMerge).toBe(false);
    });

    it("returns draft state for a draft PR", async () => {
      fetchMock.mockResolvedValue(ghOk(makePrGql({ isDraft: true })));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: string };

      expect(payload.state).toBe("draft");
    });

    it("returns merged state for a merged PR", async () => {
      fetchMock.mockResolvedValue(ghOk(makePrGql({ merged: true })));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: string };

      expect(payload.state).toBe("merged");
    });

    it("returns closed state for a closed PR", async () => {
      fetchMock.mockResolvedValue(ghOk(makePrGql({ state: "CLOSED" })));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: string };

      expect(payload.state).toBe("closed");
    });

    it("returns closed state for a closed draft PR (closed outranks draft)", async () => {
      fetchMock.mockResolvedValue(ghOk(makePrGql({ state: "CLOSED", isDraft: true })));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: string };

      expect(payload.state).toBe("closed");
    });

    it("returns merged state for a merged draft PR (merged outranks draft and closed)", async () => {
      fetchMock.mockResolvedValue(
        ghOk(makePrGql({ state: "CLOSED", merged: true, isDraft: true })),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: string };

      expect(payload.state).toBe("merged");
    });

    it("returns approved reviewDecision from GitHub without inferring it", async () => {
      fetchMock.mockResolvedValue(ghOk(makePrGql({ reviewDecision: "APPROVED" })));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { reviewDecision: string | null };

      expect(payload.reviewDecision).toBe("approved");
    });

    function review(state: string, second: number, login = "alice") {
      return {
        state,
        submittedAt: new Date(Date.UTC(2026, 10, 7, 0, 0, second)).toISOString(),
        author: { login },
      };
    }

    function nativePolicy(parameters: Record<string, unknown> = {}) {
      return {
        headRefOid: "a".repeat(40),
        baseRefOid: "b".repeat(40),
        baseRefName: "main",
        baseRef: {
          target: { oid: "b".repeat(40) },
          branchProtectionRule: null,
          rules: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                type: "PULL_REQUEST",
                parameters: {
                  requiredApprovingReviewCount: 0,
                  requireCodeOwnerReview: false,
                  requireLastPushApproval: false,
                  requiredReviewers: [],
                  ...parameters,
                },
              },
            ],
          },
        },
        reviewRequests: { nodes: [], pageInfo: { hasNextPage: false } },
        reviews: { nodes: [], pageInfo: { hasPreviousPage: false } },
      };
    }

    it.each([
      [{}, "none"],
      [{ requiredApprovingReviewCount: 2 }, "required"],
      [{ requireLastPushApproval: true }, "required"],
      [{ requiredReviewers: [{ minimumApprovals: 1, filePatterns: [] }] }, "required"],
      [{ requiredReviewers: [{ minimumApprovals: 0, filePatterns: ["src/**"] }] }, "none"],
      [{ requiredReviewers: [{ minimumApprovals: 1, filePatterns: ["src/**"] }] }, "unavailable"],
    ])("classifies complete native rules %j as %s", async (parameters, reviewRequirement) => {
      fetchMock.mockResolvedValueOnce(ghOk(makePrGql(nativePolicy(parameters))));
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({ reviewRequirement });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("reads owner absence at the exact PR base through the existing GitHub channel", async () => {
      fetchMock.mockResolvedValueOnce(
        ghOk(makePrGql(nativePolicy({ requireCodeOwnerReview: true }))),
      );
      fetchMock.mockResolvedValueOnce(
        ghOk({ data: { repository: { github: null, root: null, docs: null } } }),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({ reviewRequirement: "none" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(url).toBe("https://api.github.com/graphql");
      expect(JSON.parse(init.body as string)).toMatchObject({
        variables: {
          github: `${"b".repeat(40)}:.github/CODEOWNERS`,
          root: `${"b".repeat(40)}:CODEOWNERS`,
          docs: `${"b".repeat(40)}:docs/CODEOWNERS`,
        },
      });
    });

    it.each([
      { data: { repository: { github: { __typename: "Blob" }, root: null, docs: null } } },
      {
        data: { repository: { github: null, root: null, docs: null } },
        errors: [{ message: "permission denied" }],
      },
      { data: { repository: { github: null } } },
    ])("keeps unresolved owner applicability unavailable (%j)", async (owners) => {
      fetchMock.mockResolvedValueOnce(
        ghOk(makePrGql(nativePolicy({ requireCodeOwnerReview: true }))),
      );
      fetchMock.mockResolvedValueOnce(ghOk(owners));
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({ reviewRequirement: "unavailable" });
    });

    it("uses positive code-owner requests without pretending empty requests prove absence", async () => {
      const policy = nativePolicy({ requireCodeOwnerReview: true });
      fetchMock.mockResolvedValueOnce(
        ghOk(
          makePrGql({
            ...policy,
            reviewRequests: { nodes: [{ asCodeOwner: true }], pageInfo: { hasNextPage: false } },
          }),
        ),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({ reviewRequirement: "required" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([true, false, null])(
      "distinguishes current blocking CR eligibility (%j)",
      async (authorCanPushToRepository) => {
        const policy = nativePolicy();
        fetchMock.mockResolvedValueOnce(
          ghOk(
            makePrGql({
              ...policy,
              reviews: {
                nodes: [{ ...review("CHANGES_REQUESTED", 1), authorCanPushToRepository }],
                pageInfo: { hasPreviousPage: false },
              },
            }),
          ),
        );
        const response = await getPrStatus(
          new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
        );
        expect(await response.json()).toMatchObject({
          reviewRequirement:
            authorCanPushToRepository === true
              ? "required"
              : authorCanPushToRepository === false
                ? "none"
                : "unavailable",
          reviewers: { approved: [], changesRequested: ["alice"] },
        });
      },
    );

    it("does not turn voluntary write-eligible changes requests into a native requirement without a rule", async () => {
      const policy = nativePolicy();
      policy.baseRef.rules.nodes = [];
      fetchMock.mockResolvedValueOnce(
        ghOk(
          makePrGql({
            ...policy,
            reviews: {
              nodes: [{ ...review("CHANGES_REQUESTED", 1), authorCanPushToRepository: true }],
              pageInfo: { hasPreviousPage: false },
            },
          }),
        ),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({ reviewRequirement: "none" });
    });

    it("uses only the current account opinion when deciding whether CR blocks a native PR rule", async () => {
      fetchMock.mockResolvedValueOnce(
        ghOk(
          makePrGql({
            ...nativePolicy(),
            reviews: {
              nodes: [
                { ...review("CHANGES_REQUESTED", 1), authorCanPushToRepository: true },
                { ...review("APPROVED", 2), authorCanPushToRepository: true },
              ],
              pageInfo: { hasPreviousPage: false },
            },
          }),
        ),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({
        reviewRequirement: "none",
        reviewers: { approved: ["alice"], changesRequested: [] },
      });
    });

    it("retains GitHub's positive required-review decision even when visible rules contain no PR rule", async () => {
      const policy = nativePolicy();
      const baseRef = {
        ...policy.baseRef,
        rules: {
          nodes: [{ type: "COPILOT_CODE_REVIEW", parameters: {} }],
          pageInfo: { hasNextPage: false },
        },
      };
      fetchMock.mockResolvedValueOnce(
        ghOk(makePrGql({ ...policy, baseRef, reviewDecision: "REVIEW_REQUIRED" })),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({
        reviewRequirement: "required",
        reviewDecision: "review_required",
      });
    });

    it("keeps a positive native decision despite denied policy subfields", async () => {
      fetchMock.mockResolvedValueOnce(
        ghOk({
          ...makePrGql({ reviewDecision: "REVIEW_REQUIRED", baseRef: null }),
          errors: [
            { message: "policy permission denied", path: ["repository", "pullRequest", "baseRef"] },
          ],
        }),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({
        reviewRequirement: "required",
        reviewDecision: "review_required",
        error: "policy permission denied",
      });
    });

    it("includes classic protection in the same native classifier", async () => {
      const policy = nativePolicy();
      fetchMock.mockResolvedValueOnce(
        ghOk(
          makePrGql({
            ...policy,
            baseRef: {
              ...policy.baseRef,
              branchProtectionRule: {
                requiresApprovingReviews: true,
                requiredApprovingReviewCount: 1,
                requiresCodeOwnerReviews: false,
                requireLastPushApproval: false,
              },
            },
          }),
        ),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({ reviewRequirement: "required" });
    });

    it.each([
      { baseRef: null },
      { baseRefOid: null },
      {
        baseRef: {
          ...nativePolicy().baseRef,
          rules: { nodes: [], pageInfo: { hasNextPage: true } },
        },
      },
      { baseRef: { ...nativePolicy().baseRef, target: { oid: "c".repeat(40) } } },
      { reviews: { nodes: [], pageInfo: { hasPreviousPage: true } } },
    ])("never proves no native requirement from incomplete data (%j)", async (change) => {
      fetchMock.mockResolvedValueOnce(ghOk(makePrGql({ ...nativePolicy(), ...change })));
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({ reviewRequirement: "unavailable" });
    });

    it("reduces the live five-review history to two current approvals with null aggregate decision", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            reviewDecision: null,
            reviews: {
              pageInfo: { hasPreviousPage: false },
              nodes: [
                review("CHANGES_REQUESTED", 1, "alice"),
                review("CHANGES_REQUESTED", 2, "bob"),
                review("APPROVED", 3, "bob"),
                review("APPROVED", 4, "alice"),
                review("APPROVED", 5, "alice"),
              ],
            },
          }),
        ),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({
        reviewDecision: null,
        reviewers: { approved: ["alice", "bob"], changesRequested: [] },
      });
      const query = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { query: string };
      expect(query.query).toContain("reviews(last:100)");
      expect(query.query).toContain("submittedAt");
      expect(query.query).toContain("reviewDecision");
      expect(query.query).not.toContain("latestOpinionatedReviews");
      expect(query.query).toContain("pageInfo { hasPreviousPage }");
    });

    it.each([
      [
        "comments and pending keep approval",
        [
          review("APPROVED", 1),
          { state: "COMMENTED", author: { login: "alice" } },
          { state: "PENDING", submittedAt: null, author: { login: "alice" } },
        ],
        ["alice"],
        [],
      ],
      [
        "changes replace approval",
        [review("APPROVED", 1), review("CHANGES_REQUESTED", 2)],
        [],
        ["alice"],
      ],
      [
        "approval replaces changes",
        [review("CHANGES_REQUESTED", 1), review("APPROVED", 2)],
        ["alice"],
        [],
      ],
      ["dismissal clears approval", [review("APPROVED", 1), review("DISMISSED", 2)], [], []],
      [
        "approval restores after dismissal",
        [review("APPROVED", 1), review("DISMISSED", 2), review("APPROVED", 3)],
        ["alice"],
        [],
      ],
      [
        "latest account spelling survives case folding",
        [review("CHANGES_REQUESTED", 1, "ALICE"), review("APPROVED", 2, "alice")],
        ["alice"],
        [],
      ],
      [
        "publication time beats connection order",
        [review("APPROVED", 3), review("CHANGES_REQUESTED", 1), review("DISMISSED", 2)],
        ["alice"],
        [],
      ],
      [
        "equal publication times preserve connection order",
        [review("APPROVED", 1), review("CHANGES_REQUESTED", 1)],
        [],
        ["alice"],
      ],
      [
        "deleted authors do not affect current opinions",
        [review("APPROVED", 1), { state: "CHANGES_REQUESTED", author: null }],
        ["alice"],
        [],
      ],
    ])("reduces review history: %s", async (_name, nodes, approved, changesRequested) => {
      fetchMock.mockResolvedValue(
        ghOk(makePrGql({ reviews: { nodes, pageInfo: { hasPreviousPage: false } } })),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({ reviewers: { approved, changesRequested } });
    });

    it.each([
      undefined,
      null,
      { nodes: [], pageInfo: { hasPreviousPage: true } },
      { nodes: [], pageInfo: {} },
      { nodes: "invalid", pageInfo: { hasPreviousPage: false } },
      { nodes: [null], pageInfo: { hasPreviousPage: false } },
      {
        nodes: [{ state: "APPROVED", author: { login: 3 } }],
        pageInfo: { hasPreviousPage: false },
      },
      {
        nodes: [{ ...review("APPROVED", 1), submittedAt: null }],
        pageInfo: { hasPreviousPage: false },
      },
      {
        nodes: [{ ...review("CHANGES_REQUESTED", 1), submittedAt: "invalid" }],
        pageInfo: { hasPreviousPage: false },
      },
      {
        nodes: [{ ...review("DISMISSED", 1), submittedAt: "123" }],
        pageInfo: { hasPreviousPage: false },
      },
      { nodes: [review("UNKNOWN", 1)], pageInfo: { hasPreviousPage: false } },
    ])(
      "hides unavailable or incomplete reviewer metadata without losing PR status (%j)",
      async (reviews) => {
        fetchMock.mockResolvedValue(ghOk(makePrGql({ reviewDecision: "APPROVED", reviews })));
        const response = await getPrStatus(
          new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
        );
        expect(await response.json()).toMatchObject({
          state: "open",
          reviewDecision: "approved",
          reviewers: null,
        });
      },
    );

    it("distinguishes a complete empty reviewer list from unknown", async () => {
      fetchMock.mockResolvedValue(
        ghOk(makePrGql({ reviews: { nodes: [], pageInfo: { hasPreviousPage: false } } })),
      );
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      expect(await response.json()).toMatchObject({
        reviewers: { approved: [], changesRequested: [] },
      });
    });

    it("does not infer approval from resolved review threads", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            reviewDecision: null,
            reviewThreads: {
              nodes: [{ isResolved: true }, { isResolved: true }],
            },
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as {
        reviewDecision: string | null;
        unresolvedThreads: number;
      };

      expect(payload.reviewDecision).toBeNull();
      expect(payload.unresolvedThreads).toBe(0);
    });

    it("returns CI success status", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { ciStatus: string };

      expect(payload.ciStatus).toBe("success");
    });

    it("returns canMerge when GitHub reports a clean mergeable PR", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { canMerge: boolean; mergeConflict: boolean };

      expect(payload.canMerge).toBe(true);
      expect(payload.mergeConflict).toBe(false);
    });

    it("returns canMerge false for a dirty PR", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            mergeable: "CONFLICTING",
            mergeStateStatus: "DIRTY",
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { canMerge: boolean; mergeConflict: boolean };

      expect(payload.canMerge).toBe(false);
      expect(payload.mergeConflict).toBe(true);
    });

    it("reports mergeConflict for a CANNOT_BE_MERGED PR", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            mergeable: "UNKNOWN",
            mergeStateStatus: "CANNOT_BE_MERGED",
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { mergeConflict: boolean };

      expect(payload.mergeConflict).toBe(true);
    });

    it("returns CI failure for FAILURE rollup", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { ciStatus: string };

      expect(payload.ciStatus).toBe("failure");
    });

    it("maps ERROR rollup state to CI failure", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] },
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { ciStatus: string };

      expect(payload.ciStatus).toBe("failure");
    });

    it("returns CI pending status", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { ciStatus: string };

      expect(payload.ciStatus).toBe("pending");
    });

    it("counts total and unresolved review threads", async () => {
      fetchMock.mockResolvedValue(
        ghOk(
          makePrGql({
            reviewThreads: {
              nodes: [{ isResolved: true }, { isResolved: false }, { isResolved: false }],
            },
          }),
        ),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as {
        totalThreads: number;
        unresolvedThreads: number;
      };

      expect(payload.totalThreads).toBe(3);
      expect(payload.unresolvedThreads).toBe(2);
    });

    it("returns an empty payload when PR is not found in GraphQL response", async () => {
      fetchMock.mockResolvedValue(ghOk({ data: { repository: { pullRequest: null } } }));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as {
        state: null;
        ciStatus: null;
        totalThreads: number;
        unresolvedThreads: number;
        error?: string;
      };

      expect(response.status).toBe(200);
      expect(payload).toMatchObject({
        state: null,
        ciStatus: null,
        totalThreads: 0,
        unresolvedThreads: 0,
      });
      expect(payload.error).toBeUndefined();
    });

    it("returns an error payload when GitHub API responds with a server error", async () => {
      fetchMock.mockResolvedValue(ghErr(503));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: null; error: string };

      expect(response.status).toBe(200);
      expect(payload.state).toBeNull();
      expect(payload.error).toBe("GitHub API 503");
    });

    it("does not arm rate limiting for non-rate-limited GitHub errors with rate-limit headers", async () => {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: new Headers({
          "x-ratelimit-reset": String(Math.floor((Date.now() + 30_000) / 1000)),
          "x-ratelimit-remaining": "4999",
        }),
        json: async () => ({ message: "upstream unavailable" }),
        text: async () => JSON.stringify({ message: "upstream unavailable" }),
      });
      fetchMock.mockResolvedValueOnce(ghOk(makePrGql()));

      const first = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const second = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload1 = (await first.json()) as { error: string };
      const payload2 = (await second.json()) as { state: string };

      expect(payload1.error).toBe("GitHub API 503");
      expect(payload2.state).toBe("open");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("returns an error payload on network-level error", async () => {
      fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: null; error: string };

      expect(response.status).toBe(200);
      expect(payload.state).toBeNull();
      expect(payload.error).toBe("ECONNREFUSED");
    });

    it("returns cached response on second identical request", async () => {
      fetchMock.mockResolvedValue(ghOk(makePrGql()));

      const url = nextPrUrl();
      await getPrStatus(new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`));
      const response2 = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`),
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(response2.status).toBe(200);
    });

    it("preserves upstream error details from cache on repeated requests", async () => {
      fetchMock.mockResolvedValue(ghErr(503));

      const url = nextPrUrl();
      const response1 = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`),
      );
      const response2 = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`),
      );
      const payload1 = (await response1.json()) as { error: string };
      const payload2 = (await response2.json()) as { error: string };

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(response1.status).toBe(200);
      expect(response2.status).toBe(200);
      expect(payload1.error).toBe("GitHub API 503");
      expect(payload2.error).toBe("GitHub API 503");
    });

    it("returns GraphQL errors as a soft error payload", async () => {
      fetchMock.mockResolvedValue(
        ghOk({
          data: { repository: { pullRequest: null } },
          errors: [{ message: "Resource not accessible by integration" }],
        }),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: null; error: string };

      expect(response.status).toBe(200);
      expect(payload.state).toBeNull();
      expect(payload.error).toBe("Resource not accessible by integration");
    });

    it("fresh successful response includes stale:false and a recent fetchedAt", async () => {
      fetchMock.mockResolvedValue(ghOk(makePrGql()));
      const before = Date.now();

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as {
        state: string;
        stale: boolean;
        fetchedAt: number;
      };

      expect(payload.state).toBe("open");
      expect(payload.stale).toBe(false);
      expect(typeof payload.fetchedAt).toBe("number");
      expect(payload.fetchedAt).toBeGreaterThanOrEqual(before);
    });

    it("after a successful fetch, a subsequent error returns the prior snapshot with stale:true", async () => {
      const doReset = (globalThis as Record<string, unknown>)["__spurResetPrStatusCache"];
      if (typeof doReset === "function") (doReset as () => void)();

      const url = nextPrUrl();

      // 1) Success populates lastGoodCache and short-TTL cache.
      fetchMock.mockResolvedValueOnce(
        ghOk(
          makePrGql({
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          }),
        ),
      );
      const okResp = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`),
      );
      const okPayload = (await okResp.json()) as { fetchedAt: number; ciStatus: string };
      expect(okPayload.ciStatus).toBe("success");

      // 2) Clear the short-TTL response cache only by reaching into lastGoodCache via a
      // fresh module reset of `cache` is not exposed. Instead, we trigger a network
      // re-fetch by invalidating the short-TTL entry. The cleanest way without new
      // exports: monkey-patch Date.now to advance past CACHE_TTL_MS.
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 200_000;
        fetchMock.mockResolvedValueOnce(ghErr(503));
        const errResp = await getPrStatus(
          new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`),
        );
        const errPayload = (await errResp.json()) as {
          state: string;
          ciStatus: string;
          stale: boolean;
          fetchedAt: number;
          error: string;
        };
        expect(errResp.status).toBe(200);
        expect(errPayload.stale).toBe(true);
        expect(errPayload.state).toBe("open");
        expect(errPayload.ciStatus).toBe("success");
        expect(errPayload.error).toBe("GitHub API 503");
        expect(errPayload.fetchedAt).toBe(okPayload.fetchedAt);
      } finally {
        Date.now = realNow;
      }
    });

    it("stale error response keeps checks and reviewers.pending", async () => {
      const url = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk(
          makePrGql({
            reviews: { nodes: [], pageInfo: { hasPreviousPage: false } },
            reviewRequests: {
              nodes: [{ requestedReviewer: { __typename: "User", login: "zed" } }],
              pageInfo: { hasNextPage: false },
            },
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      state: "FAILURE",
                      contexts: {
                        nodes: [{ __typename: "StatusContext", context: "ci", state: "FAILURE" }],
                      },
                    },
                  },
                },
              ],
            },
          }),
        ),
      );
      await getPrStatus(new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`));
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 200_000;
        fetchMock.mockResolvedValueOnce(ghErr(503));
        const errResp = await getPrStatus(
          new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`),
        );
        expect(await errResp.json()).toMatchObject({
          stale: true,
          checks: [{ name: "ci", state: "failed" }],
          reviewers: { pending: [{ name: "zed", team: false }] },
        });
      } finally {
        Date.now = realNow;
      }
    });

    it("selects reviewer identity and check contexts", async () => {
      fetchMock.mockResolvedValueOnce(ghOk(makePrGql()));
      await getPrStatus(new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`));
      const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { query: string };
      expect(body.query).toContain("requestedReviewer");
      expect(body.query).toContain("EnterpriseTeam");
      expect(body.query).toContain("contexts(first:100)");
    });

    describe("reviewer requests and checks normalization", () => {
      const reviews = { nodes: [], pageInfo: { hasPreviousPage: false } };
      const approvedReviews = {
        nodes: [
          {
            state: "APPROVED",
            submittedAt: "2026-11-07T06:42:56Z",
            author: { login: "alice" },
          },
        ],
        pageInfo: { hasPreviousPage: false },
      };
      function requests(...nodes: unknown[]) {
        return { nodes, pageInfo: { hasNextPage: false } };
      }
      function rollup(...nodes: unknown[]) {
        return {
          nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { nodes } } } }],
        };
      }
      async function fetchStatus(overrides: Record<string, unknown>) {
        fetchMock.mockResolvedValueOnce(ghOk(makePrGql({ reviews, ...overrides })));
        const response = await getPrStatus(
          new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
        );
        return (await response.json()) as {
          ciStatus: string | null;
          reviewers: { approved: string[]; pending?: unknown } | null;
          checks: unknown;
        };
      }

      it("normalizes users, bots, teams and skips null reviewers, sorted by name", async () => {
        const payload = await fetchStatus({
          reviewRequests: requests(
            { requestedReviewer: { __typename: "Team", slug: "core" } },
            { requestedReviewer: null },
            { requestedReviewer: { __typename: "Bot", login: "bot" } },
            { requestedReviewer: { __typename: "EnterpriseTeam", slug: "ent" } },
            { requestedReviewer: { __typename: "User", login: "alice" } },
          ),
        });
        expect(payload.reviewers?.pending).toEqual([
          { name: "alice", team: false },
          { name: "bot", team: false },
          { name: "core", team: true },
          { name: "ent", team: true },
        ]);
      });

      it.each([
        [{ requestedReviewer: { __typename: "Weird", login: "x" } }],
        [{ requestedReviewer: { __typename: "User", login: "" } }],
        [{ requestedReviewer: { __typename: "Team" } }],
        [{}],
      ])("omits pending but keeps approvals for malformed request %j", async (node) => {
        const payload = await fetchStatus({
          reviews: approvedReviews,
          reviewRequests: requests(node),
        });
        expect(payload.reviewers?.pending).toBeUndefined();
        expect(payload.reviewers?.approved).toEqual(["alice"]);
      });

      it.each([
        [{ __typename: "CheckRun", name: "a", status: "IN_PROGRESS", conclusion: null }, "pending"],
        [{ __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: null }, "pending"],
        [
          { __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "SUCCESS" },
          "passed",
        ],
        [
          { __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "NEUTRAL" },
          "passed",
        ],
        [
          { __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "SKIPPED" },
          "passed",
        ],
        [
          { __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "FAILURE" },
          "failed",
        ],
        [
          { __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "TIMED_OUT" },
          "failed",
        ],
        [
          { __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "CANCELLED" },
          "failed",
        ],
        [{ __typename: "StatusContext", context: "a", state: "SUCCESS" }, "passed"],
        [{ __typename: "StatusContext", context: "a", state: "ERROR" }, "failed"],
        [{ __typename: "StatusContext", context: "a", state: "FAILURE" }, "failed"],
        [{ __typename: "StatusContext", context: "a", state: "PENDING" }, "pending"],
        [{ __typename: "StatusContext", context: "a", state: "EXPECTED" }, "pending"],
      ])("maps check %j to %s", async (node, state) => {
        const payload = await fetchStatus({ commits: rollup(node) });
        expect(payload.checks).toEqual([{ name: "a", state }]);
      });

      it("yields an empty list when the rollup is null", async () => {
        const payload = await fetchStatus({});
        expect(payload.checks).toEqual([]);
      });

      it.each([
        [{ __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "WEIRD" }],
        [{ __typename: "CheckRun", name: "", status: "COMPLETED", conclusion: "SUCCESS" }],
        [{ __typename: "Other", name: "a" }],
      ])("nulls checks but keeps ciStatus for malformed node %j", async (node) => {
        const payload = await fetchStatus({ commits: rollup(node) });
        expect(payload.checks).toBeNull();
        expect(payload.ciStatus).toBe("failure");
      });
    });

    it("with no prior success, an error returns EMPTY_PR_STATUS with error and stale:false", async () => {
      const doReset = (globalThis as Record<string, unknown>)["__spurResetPrStatusCache"];
      if (typeof doReset === "function") (doReset as () => void)();

      fetchMock.mockResolvedValueOnce(ghErr(503));
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as {
        state: null;
        error: string;
        stale: boolean;
        fetchedAt?: number;
      };

      expect(payload.state).toBeNull();
      expect(payload.error).toBe("GitHub API 503");
      expect(payload.stale).toBe(false);
      expect(payload.fetchedAt).toBeUndefined();
    });

    it("returns a soft error while rate-limit window is active", async () => {
      const resetAt = Math.floor((Date.now() + 30_000) / 1000);
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: new Headers({
          "x-ratelimit-reset": String(resetAt),
          "x-ratelimit-remaining": "0",
        }),
        json: async () => ({ message: "rate limited" }),
        text: async () => JSON.stringify({ message: "rate limited" }),
      });

      // First call: triggers the 403 → sets rateLimitResetAt
      await getPrStatus(new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`));

      // Second call (different URL): should be blocked by in-memory rate limit
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: null; error: string };

      expect(response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(payload.state).toBeNull();
      expect(payload.error).toContain("GitHub rate limit");
    });

    it("arms the rate-limit window from a GraphQL rate-limit error", async () => {
      fetchMock.mockResolvedValueOnce(
        ghOk({
          data: { repository: { pullRequest: null } },
          errors: [{ message: "API rate limit exceeded for user" }],
        }),
      );

      const first = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const firstPayload = (await first.json()) as { state: null; error: string };
      expect(first.status).toBe(200);
      expect(firstPayload.error).toContain("API rate limit exceeded for user");

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { state: null; error: string };

      expect(response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(payload.error).toContain("GitHub rate limit");
    });

    it("arms the rate-limit window from a structured RATE_LIMITED error type using the header's reset time", async () => {
      const resetAt = Math.floor((Date.now() + 30_000) / 1000);
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "x-ratelimit-reset": String(resetAt) }),
        json: async () => ({
          data: { repository: { pullRequest: null } },
          errors: [{ type: "RATE_LIMITED", message: "You have exceeded a quota" }],
        }),
        text: async () => "",
      });

      await getPrStatus(new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`));
      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { error: string };

      expect(response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const match = payload.error.match(/retry in (\d+)s/);
      expect(match).not.toBeNull();
      const waitSeconds = Number(match?.[1]);
      expect(waitSeconds).toBeLessThanOrEqual(30);
    });

    it("does not arm the rate-limit window for a non-rate-limit GraphQL error", async () => {
      fetchMock.mockResolvedValueOnce(
        ghOk({
          data: { repository: { pullRequest: null } },
          errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
        }),
      );
      fetchMock.mockResolvedValueOnce(ghOk(makePrGql()));

      const first = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const second = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload1 = (await first.json()) as { error: string };
      const payload2 = (await second.json()) as { state: string };

      expect(payload1.error).toBe("Could not resolve to a Repository");
      expect(payload2.state).toBe("open");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("keeps resolved PR data when GraphQL also reports a rate-limit error", async () => {
      fetchMock.mockResolvedValueOnce(
        ghOk({
          ...makePrGql({
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          }),
          errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
        }),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as {
        state: string;
        ciStatus: string;
        error: string;
      };

      expect(response.status).toBe(200);
      expect(payload.state).toBe("open");
      expect(payload.ciStatus).toBe("success");
      expect(payload.error).toContain("API rate limit exceeded");

      // The window must also be armed on the data-bearing path: a subsequent
      // request for a different PR should short-circuit without hitting the network.
      const second = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const secondPayload = (await second.json()) as { error: string };

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(secondPayload.error).toContain("GitHub rate limit");
    });

    it("arms the rate-limit window and does not record a fake empty PR status for a message-less rate-limit error", async () => {
      fetchMock.mockResolvedValueOnce(
        ghOk({
          data: { repository: { pullRequest: null } },
          errors: [{ type: "RATE_LIMITED" }],
        }),
      );

      const first = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const firstPayload = (await first.json()) as {
        state: null;
        error?: string;
        fetchedAt?: number;
      };
      expect(firstPayload.state).toBeNull();
      expect(firstPayload.error).toBe("GitHub GraphQL error");
      expect(firstPayload.fetchedAt).toBeUndefined();

      const second = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const secondPayload = (await second.json()) as { error: string };

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(secondPayload.error).toContain("GitHub rate limit");
    });

    it("joins every GraphQL error message into the payload error", async () => {
      fetchMock.mockResolvedValue(
        ghOk({
          data: { repository: { pullRequest: null } },
          errors: [{ message: "first failure" }, { message: "second failure" }],
        }),
      );

      const response = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${nextPrUrl()}`),
      );
      const payload = (await response.json()) as { error: string };

      expect(response.status).toBe(200);
      expect(payload.error).toContain("first failure");
      expect(payload.error).toContain("second failure");
    });

    it("caches a PR-present-with-error payload at the shorter error TTL, not the full success TTL", async () => {
      fetchMock.mockResolvedValue(
        ghOk({
          ...makePrGql(),
          errors: [{ type: "NOT_FOUND", message: "partial data error" }],
        }),
      );

      const url = nextPrUrl();
      const first = await getPrStatus(
        new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`),
      );
      const firstPayload = (await first.json()) as { error: string };
      expect(firstPayload.error).toBe("partial data error");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 70_000;
        await getPrStatus(new NextRequest(`http://localhost:3000/api/pr-status?url=${url}`));
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        Date.now = realNow;
      }
    });
  });

  describe("POST /api/pr-status/batch", () => {
    const fetchMock = vi.fn();

    // Use a counter to generate unique PR numbers, avoiding module-level cache hits
    let prCounter = 9000;
    function nextPrUrl() {
      return `https://github.com/owner/repo/pull/${prCounter++}`;
    }

    function postBatch(urls: unknown) {
      return postPrStatusBatch(
        new NextRequest("http://localhost:3000/api/pr-status/batch", {
          method: "POST",
          body: JSON.stringify({ urls }),
        }),
      );
    }

    function makePrNode(overrides: Record<string, unknown> = {}) {
      return {
        state: "OPEN",
        isDraft: false,
        merged: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        reviewThreads: { nodes: [] },
        commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
        ...overrides,
      };
    }

    function aliasedGql(nodesByAlias: Record<string, unknown>) {
      const data: Record<string, unknown> = {};
      for (const [alias, node] of Object.entries(nodesByAlias)) {
        data[alias] = { pullRequest: node };
      }
      return { data };
    }

    beforeEach(() => {
      vi.stubGlobal("fetch", fetchMock);
      fetchMock.mockReset();
      process.env["GITHUB_TOKEN"] = "test-token";
      resetGitHubApiStateForTests();
      const reset = (globalThis as Record<string, unknown>)["__spurResetPrStatusCache"];
      if (typeof reset === "function") (reset as () => void)();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      delete process.env["GITHUB_TOKEN"];
    });

    it("returns 400 when urls is not an array", async () => {
      const response = await postBatch("not-an-array");
      expect(response.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns reviewer metadata through the shared batch selection", async () => {
      const url = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk(
          aliasedGql({
            pr0: makePrNode({
              reviews: {
                nodes: [
                  {
                    state: "CHANGES_REQUESTED",
                    submittedAt: "2026-11-07T06:42:56Z",
                    author: { login: "alice" },
                  },
                ],
                pageInfo: { hasPreviousPage: false },
              },
            }),
          }),
        ),
      );
      const response = await postBatch([url]);
      expect(await response.json()).toMatchObject({
        results: { [url]: { reviewers: { approved: [], changesRequested: ["alice"] } } },
      });
      const query = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as { query: string };
      expect(query.query).toContain("reviews(last:100)");
      expect(query.query).toContain("submittedAt");
      expect(query.query).toContain("reviewDecision");
      expect(query.query).not.toContain("latestOpinionatedReviews");
    });

    it("returns pending reviewers and checks in batch results", async () => {
      const url = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk(
          aliasedGql({
            pr0: makePrNode({
              reviews: { nodes: [], pageInfo: { hasPreviousPage: false } },
              reviewRequests: {
                nodes: [{ requestedReviewer: { __typename: "Team", slug: "core" } }],
                pageInfo: { hasNextPage: false },
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        state: "SUCCESS",
                        contexts: {
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "lint",
                              status: "COMPLETED",
                              conclusion: "SUCCESS",
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            }),
          }),
        ),
      );
      const response = await postBatch([url]);
      expect(await response.json()).toMatchObject({
        results: {
          [url]: {
            reviewers: { pending: [{ name: "core", team: true }] },
            checks: [{ name: "lint", state: "passed" }],
          },
        },
      });
    });

    it("shares the authoritative positive REVIEW_REQUIRED decision in batch responses", async () => {
      const url = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk(
          aliasedGql({
            pr0: makePrNode({
              reviewDecision: "REVIEW_REQUIRED",
              headRefOid: "a".repeat(40),
              baseRefOid: "b".repeat(40),
              baseRefName: "main",
              baseRef: {
                target: { oid: "b".repeat(40) },
                branchProtectionRule: null,
                rules: {
                  nodes: [{ type: "COPILOT_CODE_REVIEW", parameters: {} }],
                  pageInfo: { hasNextPage: false },
                },
              },
            }),
          }),
        ),
      );
      const response = await postBatch([url]);
      expect(await response.json()).toMatchObject({
        results: { [url]: { reviewRequirement: "required", reviewDecision: "review_required" } },
      });
    });

    it("preserves positive native decision and alias error for denied policy fields in batch", async () => {
      const url = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk({
          ...aliasedGql({ pr0: makePrNode({ reviewDecision: "REVIEW_REQUIRED", baseRef: null }) }),
          errors: [
            { message: "policy permission denied", path: ["pr0", "pullRequest", "baseRef"] },
          ],
        }),
      );
      const response = await postBatch([url]);
      expect(await response.json()).toMatchObject({
        results: {
          [url]: {
            reviewRequirement: "required",
            reviewDecision: "review_required",
            error: "policy permission denied",
          },
        },
      });
    });

    it("returns 400 for more than 100 urls", async () => {
      const urls = Array.from({ length: 101 }, () => nextPrUrl());
      const response = await postBatch(urls);
      expect(response.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("omits an invalid URL from results without a 400", async () => {
      const validUrl = nextPrUrl();
      fetchMock.mockResolvedValueOnce(ghOk(aliasedGql({ pr0: makePrNode() })));

      const response = await postBatch([validUrl, "https://example.com/not-a-pr"]);
      const payload = (await response.json()) as { results: Record<string, unknown> };

      expect(response.status).toBe(200);
      expect(Object.keys(payload.results)).toEqual([validUrl]);
    });

    it("issues zero fetch when every URL is already cached", async () => {
      const url = nextPrUrl();
      fetchMock.mockResolvedValueOnce(ghOk(aliasedGql({ pr0: makePrNode() })));
      await postBatch([url]); // warms the cache
      fetchMock.mockReset();

      const response = await postBatch([url]);
      const payload = (await response.json()) as {
        results: Record<string, { state: string | null }>;
      };

      expect(fetchMock).not.toHaveBeenCalled();
      expect(payload.results[url]?.state).toBe("open");
    });

    it("issues exactly one fetch with one alias per uncached PR on a partial cache miss", async () => {
      const cachedUrl = nextPrUrl();
      const missUrl = nextPrUrl();
      fetchMock.mockResolvedValueOnce(ghOk(aliasedGql({ pr0: makePrNode() })));
      await postBatch([cachedUrl]); // warms cachedUrl
      fetchMock.mockReset();

      fetchMock.mockResolvedValueOnce(
        ghOk(aliasedGql({ pr0: makePrNode({ state: "MERGED", merged: true }) })),
      );

      const response = await postBatch([cachedUrl, missUrl]);
      const payload = (await response.json()) as {
        results: Record<string, { state: string | null }>;
      };

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
      const body = JSON.parse(init.body) as { query: string };
      expect(body.query.match(/pr\d+: repository/g)).toHaveLength(1);
      expect(payload.results[cachedUrl]?.state).toBe("open");
      expect(payload.results[missUrl]?.state).toBe("merged");
    });

    it("returns a stale last-good snapshot with the rate-limit error per miss, issuing zero fetch", async () => {
      vi.useFakeTimers();
      try {
        const readyUrl = nextPrUrl();
        fetchMock.mockResolvedValueOnce(ghOk(aliasedGql({ pr0: makePrNode() })));
        await postBatch([readyUrl]); // warms last-good + the short-lived response cache

        vi.advanceTimersByTime(130_000); // expire the short-lived cache; last-good persists

        const tripUrl = nextPrUrl();
        const resetAt = Math.floor((Date.now() + 30_000) / 1000);
        fetchMock.mockResolvedValueOnce({
          ok: false,
          status: 403,
          headers: new Headers({
            "x-ratelimit-reset": String(resetAt),
            "x-ratelimit-remaining": "0",
          }),
          json: async () => ({ message: "rate limited" }),
          text: async () => JSON.stringify({ message: "rate limited" }),
        });
        await postBatch([tripUrl]); // trips the shared rate-limit window

        fetchMock.mockClear();
        const response = await postBatch([readyUrl]);
        const payload = (await response.json()) as {
          results: Record<string, { state: string | null; stale?: boolean; error?: string }>;
        };

        expect(fetchMock).not.toHaveBeenCalled();
        expect(payload.results[readyUrl]?.stale).toBe(true);
        expect(payload.results[readyUrl]?.state).toBe("open");
        expect(payload.results[readyUrl]?.error).toContain("GitHub rate limit");
      } finally {
        vi.useRealTimers();
      }
    });

    it("arms the rate-limit window from a 200 body with a path-less RATE_LIMITED error", async () => {
      const firstUrl = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk({
          data: null,
          errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
        }),
      );

      const first = await postBatch([firstUrl]);
      const firstPayload = (await first.json()) as {
        results: Record<string, { state: string | null; error?: string }>;
      };
      expect(firstPayload.results[firstUrl]?.state).toBeNull();
      expect(firstPayload.results[firstUrl]?.error).toContain("API rate limit exceeded");

      fetchMock.mockClear();
      const secondUrl = nextPrUrl();
      const second = await postBatch([secondUrl]);
      const secondPayload = (await second.json()) as {
        results: Record<string, { error?: string }>;
      };

      expect(fetchMock).not.toHaveBeenCalled();
      expect(secondPayload.results[secondUrl]?.error).toContain("GitHub rate limit");
    });

    it("keeps the last-good snapshot, marked stale, when a 200 body carries a path-less error", async () => {
      vi.useFakeTimers();
      try {
        const url = nextPrUrl();
        fetchMock.mockResolvedValueOnce(ghOk(aliasedGql({ pr0: makePrNode() })));
        await postBatch([url]); // warms last-good + the short-lived response cache
        vi.advanceTimersByTime(130_000); // expire the short-lived cache; last-good persists

        fetchMock.mockResolvedValueOnce(
          ghOk({ data: null, errors: [{ message: "Something went wrong while executing" }] }),
        );
        const response = await postBatch([url]);
        const payload = (await response.json()) as {
          results: Record<string, { state: string | null; stale?: boolean; error?: string }>;
        };

        expect(payload.results[url]?.state).toBe("open");
        expect(payload.results[url]?.stale).toBe(true);
        expect(payload.results[url]?.error).toContain("Something went wrong");
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the last-good snapshot, marked stale, when a 200 body carries a message-less RATE_LIMITED error", async () => {
      vi.useFakeTimers();
      try {
        const url = nextPrUrl();
        fetchMock.mockResolvedValueOnce(ghOk(aliasedGql({ pr0: makePrNode() })));
        await postBatch([url]);
        vi.advanceTimersByTime(130_000);

        fetchMock.mockResolvedValueOnce(ghOk({ data: null, errors: [{ type: "RATE_LIMITED" }] }));
        const response = await postBatch([url]);
        const payload = (await response.json()) as {
          results: Record<string, { state: string | null; stale?: boolean; error?: string }>;
        };

        expect(payload.results[url]?.state).toBe("open");
        expect(payload.results[url]?.stale).toBe(true);
        expect(payload.results[url]?.error).toBe("GitHub GraphQL error");
      } finally {
        vi.useRealTimers();
      }
    });

    it("resolves the successful alias and records the GraphQL error for the failed one on a partial error", async () => {
      const okUrl = nextPrUrl();
      const failUrl = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk({
          data: { pr0: { pullRequest: makePrNode() }, pr1: { pullRequest: null } },
          errors: [{ message: "Could not resolve to a PullRequest", path: ["pr1", "pullRequest"] }],
        }),
      );

      const response = await postBatch([okUrl, failUrl]);
      const payload = (await response.json()) as {
        results: Record<string, { state: string | null; error?: string }>;
      };

      expect(response.status).toBe(200);
      expect(payload.results[okUrl]?.state).toBe("open");
      expect(payload.results[okUrl]?.error).toBeUndefined();
      expect(payload.results[failUrl]?.state).toBeNull();
      expect(payload.results[failUrl]?.error).toContain("Could not resolve to a PullRequest");
    });

    it("attaches a matching GraphQL error to a resolved node instead of dropping it", async () => {
      const url = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk({
          data: { pr0: { pullRequest: makePrNode() } },
          errors: [{ message: "partial data error", path: ["pr0", "pullRequest", "commits"] }],
        }),
      );

      const response = await postBatch([url]);
      const payload = (await response.json()) as {
        results: Record<string, { state: string | null; error?: string }>;
      };

      expect(response.status).toBe(200);
      expect(payload.results[url]?.state).toBe("open");
      expect(payload.results[url]?.error).toBe("partial data error");
    });

    it("maps a GraphQL error to only its own alias, leaving an unrelated null node genuinely absent", async () => {
      const errorUrl = nextPrUrl();
      const absentUrl = nextPrUrl();
      fetchMock.mockResolvedValueOnce(
        ghOk({
          data: { pr0: { pullRequest: null }, pr1: { pullRequest: null } },
          errors: [{ message: "Could not resolve to a PullRequest", path: ["pr0", "pullRequest"] }],
        }),
      );

      const response = await postBatch([errorUrl, absentUrl]);
      const payload = (await response.json()) as {
        results: Record<string, { state: string | null; error?: string }>;
      };

      expect(response.status).toBe(200);
      // pr0 (errorUrl) carries the GraphQL error.
      expect(payload.results[errorUrl]?.state).toBeNull();
      expect(payload.results[errorUrl]?.error).toContain("Could not resolve to a PullRequest");
      // pr1 (absentUrl) has no matching error entry — it's genuinely absent,
      // not tainted by pr0's unrelated error message.
      expect(payload.results[absentUrl]?.state).toBeNull();
      expect(payload.results[absentUrl]?.error).toBeUndefined();
    });

    it("records a per-miss error and returns 200 for a non-rate-limit GitHub API failure", async () => {
      const url = nextPrUrl();
      fetchMock.mockResolvedValueOnce(ghErr(500, { message: "Internal Server Error" }));

      const response = await postBatch([url]);
      const payload = (await response.json()) as {
        results: Record<string, { state: string | null; error?: string }>;
      };

      expect(response.status).toBe(200);
      expect(payload.results[url]?.state).toBeNull();
      expect(payload.results[url]?.error).toContain("GitHub API 500");
    });

    it("records a per-miss error and returns 200 when the GitHub fetch throws", async () => {
      const url = nextPrUrl();
      fetchMock.mockRejectedValueOnce(new Error("network unreachable"));

      const response = await postBatch([url]);
      const payload = (await response.json()) as {
        results: Record<string, { state: string | null; error?: string }>;
      };

      expect(response.status).toBe(200);
      expect(payload.results[url]?.state).toBeNull();
      expect(payload.results[url]?.error).toContain("network unreachable");
    });
  });

  describe("POST /api/pr-status/merge", () => {
    beforeEach(() => {
      vi.stubGlobal("fetch", vi.fn());
      delete process.env["GITHUB_TOKEN"];
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("returns 400 when url is missing", async () => {
      const response = await mergePr(
        new NextRequest("http://localhost:3000/api/pr-status/merge", {
          method: "POST",
          body: JSON.stringify({}),
        }),
      );
      expect(response.status).toBe(400);
    });

    it("merges a PR with squash and returns ok", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        ghOk({
          merged: true,
          sha: "abc123",
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const response = await mergePr(
        new NextRequest("http://localhost:3000/api/pr-status/merge", {
          method: "POST",
          body: JSON.stringify({ url: "https://github.com/owner/repo/pull/42" }),
        }),
      );
      const payload = (await response.json()) as { ok: boolean; sha: string };

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(true);
      expect(payload.sha).toBe("abc123");
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/repo/pulls/42/merge",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ merge_method: "squash" }),
        }),
      );
    });

    it("surfaces GitHub merge errors", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ghErr(405, { message: "Not mergeable" })));

      const response = await mergePr(
        new NextRequest("http://localhost:3000/api/pr-status/merge", {
          method: "POST",
          body: JSON.stringify({ url: "https://github.com/owner/repo/pull/42" }),
        }),
      );
      const payload = (await response.json()) as { error: string };

      expect(response.status).toBe(405);
      expect(payload.error).toBe("Not mergeable");
    });
  });

  // ── Authorization account rotation ─────────────────────────────────────

  describe("Authorization account rotation", () => {
    it("POST /api/sessions/:id/switch-auth forwards accountId to the daemon", async () => {
      mockedSpurRequestJson.mockResolvedValue(sessionFixture({ id: "api-a1" }));

      const response = await switchAuth(
        new Request("http://localhost:3000/api/sessions/api-a1/switch-auth", {
          method: "POST",
          body: JSON.stringify({ accountId: "  acc-2  " }),
        }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );

      expect(response.status).toBe(200);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/sessions/api-a1/switch-auth",
        expect.objectContaining({ method: "POST" }),
      );
      const body = JSON.parse((mockedSpurRequestJson.mock.calls[0]?.[1] as { body: string }).body);
      expect(body).toEqual({ accountId: "acc-2" });
    });

    it("POST /api/sessions/:id/switch-auth forwards force when true", async () => {
      mockedSpurRequestJson.mockResolvedValue(sessionFixture());

      await switchAuth(
        new Request("http://localhost:3000/api/sessions/api-a1/switch-auth", {
          method: "POST",
          body: JSON.stringify({ accountId: "acc-2", force: true }),
        }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );

      const body = JSON.parse((mockedSpurRequestJson.mock.calls[0]?.[1] as { body: string }).body);
      expect(body).toEqual({ accountId: "acc-2", force: true });
    });

    it("POST /api/sessions/:id/switch-auth rejects a blank accountId", async () => {
      const response = await switchAuth(
        new Request("http://localhost:3000/api/sessions/api-a1/switch-auth", {
          method: "POST",
          body: JSON.stringify({ accountId: "   " }),
        }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );

      expect(response.status).toBe(400);
      expect(mockedSpurRequestJson).not.toHaveBeenCalled();
    });

    it("POST /api/sessions/:id/switch-auth forwards accountId null as Auto", async () => {
      mockedSpurRequestJson.mockResolvedValue(sessionFixture());

      const response = await switchAuth(
        new Request("http://localhost:3000/api/sessions/api-a1/switch-auth", {
          method: "POST",
          body: JSON.stringify({ accountId: null }),
        }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );

      expect(response.status).toBe(200);
      const body = JSON.parse((mockedSpurRequestJson.mock.calls[0]?.[1] as { body: string }).body);
      expect(body).toEqual({ accountId: null });
    });

    it("POST /api/sessions/:id/switch-auth keeps the daemon 409 status", async () => {
      mockedSpurRequestJson.mockRejectedValue(
        new SpurDaemonError("Direct authorization cannot switch in place", 409),
      );

      const response = await switchAuth(
        new Request("http://localhost:3000/api/sessions/api-a1/switch-auth", {
          method: "POST",
          body: JSON.stringify({ accountId: "acc-2" }),
        }),
        { params: Promise.resolve({ id: "api-a1" }) },
      );

      expect(response.status).toBe(409);
    });

    it("GET /api/auth-accounts returns accounts and pools", async () => {
      const result = {
        accounts: [
          {
            id: "acc-1",
            provider: "codex",
            label: "Work",
            createdAt: "2026-07-01T00:00:00.000Z",
            authenticated: true,
            status: "ready",
          },
        ],
        pools: { codex: { defaultAccountId: "acc-1", defaultGeneration: 0, autoRotate: true } },
      };
      mockedSpurRequestJson.mockResolvedValue(result);

      const response = await listAuthAccounts(
        new Request("http://localhost:3000/api/auth-accounts"),
      );

      expect(response.status).toBe(200);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/auth-accounts");
      expect(await response.json()).toEqual(result);
    });

    it("GET /api/auth-accounts forwards the encoded picker project only", async () => {
      const result = {
        accounts: [],
        pools: {},
        hostIdentities: { claude: { email: "native@example.test" } },
      };
      mockedSpurRequestJson.mockResolvedValue(result);
      const response = await listAuthAccounts(
        new Request(
          "http://localhost:3000/api/auth-accounts?includeHost=true&project=api%26provider%3Dcodex&extra=ignored",
        ),
      );
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/auth-accounts?includeHost=true&project=api%26provider%3Dcodex",
      );
      expect(await response.json()).toEqual(result);
    });

    it("GET /api/auth-accounts keeps unresolved picker requests managed-only", async () => {
      mockedSpurRequestJson.mockResolvedValue({ accounts: [], pools: {} });
      const response = await listAuthAccounts(
        new Request("http://localhost:3000/api/auth-accounts?includeHost=true"),
      );
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/auth-accounts");
      expect(await response.json()).toEqual({ accounts: [], pools: {} });
    });

    it("GET /api/auth-accounts returns 502 when the daemon is unreachable", async () => {
      mockedSpurRequestJson.mockRejectedValue(new Error("daemon down"));

      const response = await listAuthAccounts(
        new Request("http://localhost:3000/api/auth-accounts"),
      );

      expect(response.status).toBe(502);
      expect(((await response.json()) as { error: string }).error).toBe("daemon down");
    });

    it("POST /api/auth-accounts forwards the provider only, even when a label is sent", async () => {
      mockedSpurRequestJson.mockResolvedValue({ account: { id: "acc-9" } });

      const response = await addAuthAccount(
        new Request("http://localhost:3000/api/auth-accounts", {
          method: "POST",
          body: JSON.stringify({ provider: "codex", label: "  Work  " }),
        }),
      );

      expect(response.status).toBe(201);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/auth-accounts",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ provider: "codex" }),
        }),
      );
    });

    it("DELETE /api/auth-accounts/:id keeps the daemon in-use 409", async () => {
      mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("in use", 409));

      const response = await removeAuthAccount(
        new Request("http://localhost:3000/api/auth-accounts/acc-1", { method: "DELETE" }),
        { params: Promise.resolve({ id: "acc-1" }) },
      );

      expect(response.status).toBe(409);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/auth-accounts/acc-1", {
        method: "DELETE",
      });
    });

    it("POST /api/auth-accounts/:id/login starts sign-in", async () => {
      const login = { accountId: "acc-1", status: "pending", url: "https://example.test/auth" };
      mockedSpurRequestJson.mockResolvedValue(login);

      const response = await startAuthLogin(
        new Request("http://localhost:3000/api/auth-accounts/acc-1/login", { method: "POST" }),
        { params: Promise.resolve({ id: "acc-1" }) },
      );

      expect(await response.json()).toEqual(login);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/auth-accounts/acc-1/login",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("GET /api/auth-accounts/:id/login-status reads sign-in state", async () => {
      mockedSpurRequestJson.mockResolvedValue({ accountId: "acc-1", status: "ready" });

      const response = await readAuthLoginStatus(
        new Request("http://localhost:3000/api/auth-accounts/acc-1/login-status"),
        { params: Promise.resolve({ id: "acc-1" }) },
      );

      expect(response.status).toBe(200);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/auth-accounts/acc-1/login-status");
    });

    it.each([
      [{ input: "  code-1  " }, { input: "code-1" }],
      [{ cancel: true }, { cancel: true }],
    ])("POST /api/auth-accounts/:id/login-input forwards %j", async (sent, forwarded) => {
      mockedSpurRequestJson.mockResolvedValue({ accountId: "acc-1", status: "pending" });

      await submitAuthLoginInput(
        new Request("http://localhost:3000/api/auth-accounts/acc-1/login-input", {
          method: "POST",
          body: JSON.stringify(sent),
        }),
        { params: Promise.resolve({ id: "acc-1" }) },
      );

      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/auth-accounts/acc-1/login-input",
        expect.objectContaining({ body: JSON.stringify(forwarded) }),
      );
    });

    it("POST /api/auth-accounts/:id/login-input rejects an empty body", async () => {
      const response = await submitAuthLoginInput(
        new Request("http://localhost:3000/api/auth-accounts/acc-1/login-input", {
          method: "POST",
          body: JSON.stringify({ input: "  " }),
        }),
        { params: Promise.resolve({ id: "acc-1" }) },
      );

      expect(response.status).toBe(400);
      expect(mockedSpurRequestJson).not.toHaveBeenCalled();
    });

    it("POST /api/auth-accounts/:id/login forwards the chosen method", async () => {
      mockedSpurRequestJson.mockResolvedValue({ accountId: "acc-1", status: "pending" });

      await startAuthLogin(
        new Request("http://localhost:3000/api/auth-accounts/acc-1/login", {
          method: "POST",
          body: JSON.stringify({ method: "browser", extra: 1 }),
        }),
        { params: Promise.resolve({ id: "acc-1" }) },
      );

      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/auth-accounts/acc-1/login",
        expect.objectContaining({ body: JSON.stringify({ method: "browser" }) }),
      );
    });

    it("POST /api/auth-accounts/:id/api-key forwards only the key, keeps the daemon status", async () => {
      mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("rejected", 400));

      const response = await saveAuthApiKey(
        new Request("http://localhost:3000/api/auth-accounts/acc-1/api-key", {
          method: "POST",
          body: JSON.stringify({ label: " ci ", apiKey: "sk-test-key" }),
        }),
        { params: Promise.resolve({ id: "acc-1" }) },
      );

      expect(response.status).toBe(400);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/auth-accounts/acc-1/api-key",
        expect.objectContaining({ body: JSON.stringify({ apiKey: "sk-test-key" }) }),
      );
      expect(JSON.stringify(await response.json())).not.toContain("sk-test-key");
    });

    it.each([{ label: "ci" }, { apiKey: "" }])(
      "POST /api/auth-accounts/:id/api-key rejects %j before the daemon",
      async (sent) => {
        const response = await saveAuthApiKey(
          new Request("http://localhost:3000/api/auth-accounts/acc-1/api-key", {
            method: "POST",
            body: JSON.stringify(sent),
          }),
          { params: Promise.resolve({ id: "acc-1" }) },
        );

        expect(response.status).toBe(400);
        expect(mockedSpurRequestJson).not.toHaveBeenCalled();
      },
    );

    it.each(["null", "[]", "7", '"text"'])(
      "sign-in routes answer 400, not 500, for the JSON body %s",
      async (raw) => {
        const post = (url: string) =>
          new Request(url, {
            method: "POST",
            body: raw,
            headers: { "content-type": "text/plain" },
          });
        const params = { params: Promise.resolve({ id: "acc-1" }) };

        const responses = [
          await saveAuthApiKey(
            post("http://localhost:3000/api/auth-accounts/acc-1/api-key"),
            params,
          ),
          await startTerminalLogin(post("http://localhost:3000/api/auth-terminal-logins")),
          await startAuthLogin(post("http://localhost:3000/api/auth-accounts/acc-1/login"), params),
        ];

        expect(responses.map((response) => response.status)).toEqual([400, 400, 400]);
        expect(mockedSpurRequestJson).not.toHaveBeenCalled();
      },
    );

    it("GET /api/auth-alerts proxies the daemon alerts", async () => {
      mockedSpurRequestJson.mockResolvedValue({ alerts: [] });

      const response = await listAuthAlerts();

      expect(await response.json()).toEqual({ alerts: [] });
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/auth-alerts");
    });

    it.each([
      [{ accountId: "acc-1", extra: 1 }, { accountId: "acc-1" }],
      [{ host: "codex" }, { host: "codex" }],
    ])("POST /api/auth-terminal-logins forwards the target %j", async (sent, forwarded) => {
      mockedSpurRequestJson.mockResolvedValue({ id: "auth-login-acc-1", status: "running" });

      const response = await startTerminalLogin(
        new Request("http://localhost:3000/api/auth-terminal-logins", {
          method: "POST",
          body: JSON.stringify(sent),
        }),
      );

      expect(response.status).toBe(200);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/auth-terminal-logins",
        expect.objectContaining({ method: "POST", body: JSON.stringify(forwarded) }),
      );
    });

    it("POST /api/auth-terminal-logins rejects an empty target", async () => {
      const response = await startTerminalLogin(
        new Request("http://localhost:3000/api/auth-terminal-logins", {
          method: "POST",
          body: JSON.stringify({}),
        }),
      );

      expect(response.status).toBe(400);
      expect(mockedSpurRequestJson).not.toHaveBeenCalled();
    });

    it("GET /api/auth-terminal-logins/:id keeps the daemon 404", async () => {
      mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("unknown", 404));

      const response = await readTerminalLogin(
        new Request("http://localhost:3000/api/auth-terminal-logins/auth-login-acc-1"),
        { params: Promise.resolve({ id: "auth-login-acc-1" }) },
      );

      expect(response.status).toBe(404);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/auth-terminal-logins/auth-login-acc-1");
    });

    it("DELETE /api/auth-terminal-logins/:id stops the terminal sign-in", async () => {
      mockedSpurRequestJson.mockResolvedValue({ stopped: "auth-login-acc-1" });

      const response = await stopTerminalLogin(
        new Request("http://localhost:3000/api/auth-terminal-logins/auth-login-acc-1", {
          method: "DELETE",
        }),
        { params: Promise.resolve({ id: "auth-login-acc-1" }) },
      );

      expect(await response.json()).toEqual({ stopped: "auth-login-acc-1" });
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/auth-terminal-logins/auth-login-acc-1", {
        method: "DELETE",
      });
    });

    it("PATCH /api/auth-pools/:provider forwards only supplied fields", async () => {
      mockedSpurRequestJson.mockResolvedValue({ pool: { autoRotate: false } });

      const response = await updateAuthPool(
        new Request("http://localhost:3000/api/auth-pools/claude", {
          method: "PATCH",
          body: JSON.stringify({ autoRotate: false }),
        }),
        { params: Promise.resolve({ provider: "claude" }) },
      );

      expect(response.status).toBe(200);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/auth-pools/claude",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ autoRotate: false }) }),
      );
    });

    // ── GET /api/projects/:id/spawn-defaults ──────────────────────────────

    it("GET /api/projects/:id/spawn-defaults forwards the agent to the daemon", async () => {
      mockedSpurRequestJson.mockResolvedValue({ model: "sonnet", worktree: false });

      const response = await getSpawnDefaults(
        new NextRequest("http://localhost:3000/api/projects/api/spawn-defaults?agent=claude"),
        { params: Promise.resolve({ id: "api" }) },
      );
      const payload = (await response.json()) as { model: string | null; worktree: boolean };

      expect(response.status).toBe(200);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith(
        "/projects/api/spawn-defaults?agent=claude",
        { timeoutMs: 8_000 },
      );
      expect(payload).toEqual({ model: "sonnet", worktree: false });
    });

    it("GET /api/projects/:id/spawn-defaults rejects an unsupported agent without calling the daemon", async () => {
      const response = await getSpawnDefaults(
        new NextRequest("http://localhost:3000/api/projects/api/spawn-defaults?agent=nope"),
        { params: Promise.resolve({ id: "api" }) },
      );

      expect(response.status).toBe(400);
      expect(mockedSpurRequestJson).not.toHaveBeenCalled();
    });

    it("GET /api/projects/:id/spawn-defaults surfaces the daemon's error status", async () => {
      mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("Unknown project: api", 404));

      const response = await getSpawnDefaults(
        new NextRequest("http://localhost:3000/api/projects/api/spawn-defaults?agent=claude"),
        { params: Promise.resolve({ id: "api" }) },
      );
      const payload = (await response.json()) as { error: string };

      expect(response.status).toBe(404);
      expect(payload.error).toBe("Unknown project: api");
    });

    // ── GET /api/cron ─────────────────────────────────────────────────────

    it("GET /api/cron forwards a trimmed project", async () => {
      const body = { projects: [], eventsSince: "2026-10-27T00:00:00.000Z" };
      mockedSpurRequestJson.mockResolvedValue(body);

      const response = await getCronJobs(
        new NextRequest("http://localhost:3000/api/cron?project=%20api%20"),
      );

      expect(response.status).toBe(200);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/projects/cron?project=api", {
        timeoutMs: 10_000,
      });
      expect(await response.json()).toEqual(body);
    });

    it("GET /api/cron without project or with empty project sends no param", async () => {
      mockedSpurRequestJson.mockResolvedValue({ projects: [], eventsSince: null });

      await getCronJobs(new NextRequest("http://localhost:3000/api/cron?project="));
      await getCronJobs(new NextRequest("http://localhost:3000/api/cron"));

      expect(mockedSpurRequestJson.mock.calls).toEqual([
        ["/projects/cron", { timeoutMs: 10_000 }],
        ["/projects/cron", { timeoutMs: 10_000 }],
      ]);
    });

    it("GET /api/cron surfaces the daemon error status", async () => {
      mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("Unknown project: api", 404));

      const response = await getCronJobs(
        new NextRequest("http://localhost:3000/api/cron?project=api"),
      );
      const payload = (await response.json()) as { error: string };

      expect(response.status).toBe(404);
      expect(payload.error).toBe("Unknown project: api");
    });

    it("GET /api/usage forwards to the daemon with a 15s timeout", async () => {
      const report = { generatedAt: "2026-11-06T00:00:00.000Z", quotas: [], tokens: [] };
      mockedSpurRequestJson.mockResolvedValue(report);

      const response = await getUsage();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(report);
      expect(mockedSpurRequestJson).toHaveBeenCalledWith("/usage", { timeoutMs: 15_000 });
    });

    it("GET /api/usage preserves the daemon error status", async () => {
      mockedSpurRequestJson.mockRejectedValue(new SpurDaemonError("usage failed", 503));

      const response = await getUsage();
      const payload = (await response.json()) as { error: string };

      expect(response.status).toBe(503);
      expect(payload.error).toBe("usage failed");
    });

    it("GET /api/usage returns 502 with the message for a plain error", async () => {
      mockedSpurRequestJson.mockRejectedValue(new Error("daemon down"));

      const response = await getUsage();
      const payload = (await response.json()) as { error: string };

      expect(response.status).toBe(502);
      expect(payload.error).toBe("daemon down");
    });

    it("GET/PATCH /api/cron/edit preserves encoded identity and scoped body", async () => {
      const url =
        "http://localhost:3000/api/cron/edit?project=%20api%20&source=nightly&trigger=audit%2Fdetail";
      const body = { revision: "revision", schedule: "0 4 * * *", blocks: [] };
      mockedSpurRequestJson.mockResolvedValue({ saved: true });
      await getCronDraft(new NextRequest(url));
      const result = await patchCronDraft(
        new NextRequest(url, { method: "PATCH", body: JSON.stringify(body) }),
      );
      expect(mockedSpurRequestJson).toHaveBeenNthCalledWith(
        1,
        "/projects/cron/edit?project=api&source=nightly&trigger=audit%2Fdetail",
        { timeoutMs: 10_000 },
      );
      expect(mockedSpurRequestJson).toHaveBeenNthCalledWith(
        2,
        "/projects/cron/edit?project=api&source=nightly&trigger=audit%2Fdetail",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify(body) }),
      );
      expect(await result.json()).toEqual({ saved: true });
    });

    it.each(["", "&trigger="])(
      "GET /api/cron/edit forwards the source settings identity%s",
      async (suffix) => {
        mockedSpurRequestJson.mockResolvedValue({ enabled: false });
        const query = `?project=api&source=nightly${suffix}`;
        const result = await getCronDraft(
          new NextRequest(`http://localhost:3000/api/cron/edit${query}`),
        );
        expect(mockedSpurRequestJson).toHaveBeenCalledWith(`/projects/cron/edit${query}`, {
          timeoutMs: 10_000,
        });
        expect(await result.json()).toEqual({ enabled: false });
      },
    );

    it.each([409, 422])(
      "PATCH /api/cron/edit preserves %s and validation fields",
      async (status) => {
        mockedSpurRequestJson.mockRejectedValue(
          new SpurDaemonError("invalid schedule", status, {
            code: "invalid_schedule",
            field: "schedule",
            secret: "excluded",
          }),
        );
        const response = await patchCronDraft(
          new NextRequest("http://localhost:3000/api/cron/edit", { method: "PATCH", body: "{}" }),
        );
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({
          error: "invalid schedule",
          code: "invalid_schedule",
          field: "schedule",
        });
      },
    );

    it("PATCH /api/cron/edit rejects malformed JSON without contacting daemon", async () => {
      const response = await patchCronDraft(
        new NextRequest("http://localhost:3000/api/cron/edit", { method: "PATCH", body: "{" }),
      );
      expect(response.status).toBe(400);
      expect(mockedSpurRequestJson).not.toHaveBeenCalled();
    });
  });

  // ── POST /api/runtime/auto-update ─────────────────────────────────────

  describe("POST /api/runtime/auto-update", () => {
    it("forwards enabled to the daemon", async () => {
      mockedSpurRequest.mockResolvedValue(
        new Response(JSON.stringify({ autoUpdate: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await postAutoUpdate(
        new NextRequest("http://localhost:3000/api/runtime/auto-update", {
          method: "POST",
          body: JSON.stringify({ enabled: true }),
        }),
      );

      expect(response.status).toBe(200);
      expect(mockedSpurRequest).toHaveBeenCalledWith(
        "/deploy/auto-update",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ enabled: true }),
        }),
      );
      await expect(response.json()).resolves.toEqual({ autoUpdate: true });
    });

    it("passes a 409 body and status through verbatim", async () => {
      const conflict = { error: "config changed on disk" };
      mockedSpurRequest.mockResolvedValue(
        new Response(JSON.stringify(conflict), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await postAutoUpdate(
        new NextRequest("http://localhost:3000/api/runtime/auto-update", {
          method: "POST",
          body: JSON.stringify({ enabled: false }),
        }),
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(conflict);
    });

    it("returns 400 on a malformed body", async () => {
      const response = await postAutoUpdate(
        new NextRequest("http://localhost:3000/api/runtime/auto-update", {
          method: "POST",
          body: "not json",
        }),
      );

      expect(response.status).toBe(400);
      expect(mockedSpurRequest).not.toHaveBeenCalled();
    });
  });
});
