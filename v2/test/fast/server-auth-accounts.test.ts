import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthAccounts,
  AuthorizationCooldownError,
  AuthorizationError,
} from "../../src/auth-accounts.js";
import { AuthLease } from "../../src/auth-lease.js";
import { AuthProxy } from "../../src/auth-proxy.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { SessionService } from "../../src/session-service.js";
import { findFreePort } from "../helpers/common.js";
import type { SessionView } from "../../src/types.js";

describe("managed authorization HTTP boundary", () => {
  let server: StartedServer | undefined;
  let directory: string | undefined;

  afterEach(async () => {
    await server?.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function fixture(): Promise<string> {
    directory = await mkdtemp(join(tmpdir(), "spur-auth-http-"));
    const port = await findFreePort();
    const config = join(directory, "config.yaml");
    await writeFile(
      config,
      `server: {host: 127.0.0.1, port: ${port}}\ndataDir: ${join(directory, "data")}\nworktreeDir: ${join(directory, "worktrees")}\n`,
    );
    server = await startServer(config, { info: () => undefined, warn: () => undefined });
    return `http://127.0.0.1:${port}`;
  }

  it("lists provider profiles and rejects a wrong provider before service dispatch", async () => {
    const list = vi
      .spyOn(SessionService.prototype, "listAuthorizationAccounts")
      .mockResolvedValue({ accounts: [], pools: {} });
    const base = await fixture();
    expect((await fetch(`${base}/auth-accounts?agent=codex`)).status).toBe(200);
    expect(list).toHaveBeenCalledWith("codex", { quota: true });
    list.mockClear();
    expect((await fetch(`${base}/auth-accounts?agent=cursor`)).status).toBe(400);
    expect(list).not.toHaveBeenCalled();
  });

  it("only requests native identity with the picker query", async () => {
    const data = {
      accounts: [],
      pools: {},
      hostIdentities: { codex: { email: "native@example.test" } },
    };
    const list = vi
      .spyOn(SessionService.prototype, "listAuthorizationAccounts")
      .mockResolvedValue(data);
    const base = await fixture();
    const response = await fetch(`${base}/auth-accounts?agent=codex&includeHost=true&project=api`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(data);
    expect(list).toHaveBeenCalledExactlyOnceWith("codex", {
      quota: true,
      includeHost: true,
      project: "api",
    });
  });

  it("forwards native account choices only from human callers", async () => {
    const view = { id: "demo-1" } as SessionView;
    const spawn = vi.spyOn(SessionService.prototype, "spawnFromRequest").mockResolvedValue(view);
    const respawn = vi.spyOn(SessionService.prototype, "respawn").mockResolvedValue(view);
    const base = await fixture();
    const paths = ["/sessions", "/sessions/background", "/sessions/demo-1/respawn"];
    const request = (path: string, origin: string, useHostAuth: unknown, caller?: string) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-spur-origin": origin,
          ...(caller ? { "x-spur-caller-session": caller } : {}),
        },
        body: JSON.stringify({ useHostAuth }),
      });
    for (const path of paths) {
      expect((await request(path, "mcp", true)).status).toBe(403);
      expect((await request(path, "cli", true, "demo-2")).status).toBe(403);
      expect((await request(path, "ui", false)).status).toBe(400);
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(respawn).not.toHaveBeenCalled();

    expect((await request("/sessions", "ui", true)).status).toBe(201);
    expect((await request("/sessions/background", "ui", true)).status).toBe(201);
    expect((await request("/sessions/demo-1/respawn", "ui", true)).status).toBe(200);
    expect(spawn.mock.calls).toEqual([
      [{ useHostAuth: true }, "foreground"],
      [{ useHostAuth: true }, "background"],
    ]);
    expect(respawn).toHaveBeenCalledExactlyOnceWith("demo-1", { useHostAuth: true });
  });

  it("validates login input and forwards explicit cancellation without treating files as ready", async () => {
    const input = vi
      .spyOn(SessionService.prototype, "authorizationLoginInput")
      .mockResolvedValue({ accountId: "work", status: "sign-in-required" });
    const base = await fixture();
    const send = (body: object) =>
      fetch(`${base}/auth-accounts/work/login-input`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await send({})).status).toBe(400);
    expect(input).not.toHaveBeenCalled();
    const response = await send({ cancel: true });
    expect(await response.json()).toEqual({ accountId: "work", status: "sign-in-required" });
    expect(input).toHaveBeenCalledWith("work", null);
  });

  it.each([{}, { autoRotate: false }, { defaultAccountId: null }])(
    "preserves omitted pool fields and explicit values %j",
    async (update) => {
      const change = vi
        .spyOn(SessionService.prototype, "updateAuthorizationPool")
        .mockResolvedValue({ defaultAccountId: null, defaultGeneration: 0, autoRotate: false });
      const base = await fixture();
      const response = await fetch(`${base}/auth-pools/codex`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
      });
      expect(response.status).toBe(200);
      expect(change).toHaveBeenCalledExactlyOnceWith("codex", update);
    },
  );

  const post = (base: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const account = (provider: "claude" | "codex") => ({
    schema: 1 as const,
    accounts: [{ id: "work", provider, createdAt: "2026-11-16T00:00:00.000Z" }],
    pools: {},
  });

  it("login forwards method; wrong method for provider is 400", async () => {
    vi.spyOn(AuthAccounts.prototype, "read").mockReturnValue(account("codex"));
    const login = vi
      .spyOn(AuthProxy.prototype, "login")
      .mockResolvedValue({ accountId: "work", status: "pending" });
    const base = await fixture();
    expect((await post(base, "/auth-accounts/work/login", { method: "browser" })).status).toBe(200);
    expect(login).toHaveBeenLastCalledWith("work", "codex", "browser");
    expect((await post(base, "/auth-accounts/work/login")).status).toBe(200);
    expect(login).toHaveBeenLastCalledWith("work", "codex", "device");
    login.mockClear();
    expect((await post(base, "/auth-accounts/work/login", { method: "oauth" })).status).toBe(400);
    expect((await post(base, "/auth-accounts/work/login", { method: "magic" })).status).toBe(400);
    expect((await post(base, "/auth-accounts/work/login", { extra: 1 })).status).toBe(400);
    expect(login).not.toHaveBeenCalled();
    vi.spyOn(AuthAccounts.prototype, "read").mockReturnValue(account("claude"));
    expect((await post(base, "/auth-accounts/work/login", { method: "device" })).status).toBe(400);
    expect((await post(base, "/auth-accounts/work/login")).status).toBe(200);
    expect(login).toHaveBeenCalledExactlyOnceWith("work", "claude", "oauth");
  });

  it("api-key takes only apiKey and never echoes it", async () => {
    vi.spyOn(AuthAccounts.prototype, "read").mockReturnValue(account("claude"));
    const setKey = vi
      .spyOn(AuthProxy.prototype, "setApiKey")
      .mockResolvedValue({ accountId: "work", status: "pending", method: "api_key" });
    const base = await fixture();
    const secret = "sk-test-secret-value";
    for (const bad of [
      {},
      { label: "A" },
      { label: "A", apiKey: secret },
      { apiKey: secret, x: 1 },
    ]) {
      const response = await post(base, "/auth-accounts/work/api-key", bad);
      expect(response.status).toBe(400);
      expect(JSON.stringify(await response.json())).not.toContain(secret);
    }
    expect(setKey).not.toHaveBeenCalled();
    const response = await post(base, "/auth-accounts/work/api-key", { apiKey: secret });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toContain(secret);
    expect(setKey).toHaveBeenCalledWith("work", "claude", secret);
  });

  it("add takes only a provider; renaming an account is gone", async () => {
    const add = vi
      .spyOn(SessionService.prototype, "addAuthorizationAccount")
      .mockResolvedValue({ id: "new", provider: "codex", createdAt: "x" });
    const base = await fixture();
    expect((await post(base, "/auth-accounts", { provider: "codex", label: "Work" })).status).toBe(
      400,
    );
    expect(add).not.toHaveBeenCalled();
    expect((await post(base, "/auth-accounts", { provider: "codex" })).status).toBe(201);
    expect(add).toHaveBeenCalledExactlyOnceWith("codex");
    const renamed = await fetch(`${base}/auth-accounts/new`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Work" }),
    });
    expect(renamed.status).toBe(404);
  });

  it("legacy /claude-accounts ignores a label and exposes only the legacy projection", async () => {
    const stored = { id: "work", provider: "claude" as const, createdAt: "x" };
    const added = vi.spyOn(AuthAccounts.prototype, "add").mockReturnValue(stored);
    vi.spyOn(AuthAccounts.prototype, "read").mockReturnValue({
      schema: 1,
      accounts: [{ ...stored, identity: { email: "alek@x.com", organizationId: "org-1" } }],
      pools: {},
    });
    vi.spyOn(AuthProxy.prototype, "configure").mockResolvedValue();
    vi.spyOn(AuthProxy.prototype, "getState").mockResolvedValue({
      accounts: [
        {
          id: "work",
          provider: "claude",
          status: "ready",
          credential: "oauth",
          identity: { email: "alek@x.com", organizationId: "org-1" },
        },
      ],
      sessions: [],
    });
    vi.spyOn(SessionService.prototype, "startAccountLogin").mockResolvedValue({
      loginTmuxSession: "claude-login-work",
    });
    const base = await fixture();
    const created = await post(base, "/claude-accounts/add", { label: "Typed" });
    expect(created.status).toBe(201);
    expect(added).toHaveBeenCalledExactlyOnceWith("claude");
    expect(await created.json()).toEqual({
      account: { id: "work", label: "New Claude account", authenticated: false },
      loginTmuxSession: "claude-login-work",
    });
    const listed = (await (await fetch(`${base}/claude-accounts`)).json()) as {
      accounts: Record<string, unknown>[];
    };
    expect(Object.keys(listed.accounts[0] ?? {}).sort()).toEqual([
      "authenticated",
      "createdAt",
      "credential",
      "id",
      "label",
      "limited",
      "provider",
      "status",
    ]);
    expect(listed.accounts[0]).toMatchObject({ label: "alek@x.com" });
    expect(JSON.stringify(listed)).not.toContain("org-1");
  });

  it("user-action record for api-key has no params", async () => {
    vi.spyOn(AuthAccounts.prototype, "read").mockReturnValue(account("claude"));
    vi.spyOn(AuthProxy.prototype, "setApiKey").mockResolvedValue({
      accountId: "work",
      status: "pending",
    });
    const base = await fixture();
    const secret = "sk-test-secret-value";
    await post(base, "/auth-accounts/work/api-key", { apiKey: secret });
    const log = await readFile(join(directory!, "data", "user-actions.jsonl"), "utf8");
    expect(log).toContain("/auth-accounts/work/api-key");
    expect(log).not.toContain(secret);
    expect(log).not.toContain('"params"');
  });

  it("auth-alerts returns service alerts", async () => {
    const alerts = [
      {
        id: "managed:work",
        kind: "managed" as const,
        provider: "claude" as const,
        accountId: "work",
        label: "Work",
        since: "2026-11-16T09:00:00Z",
        sessionsWaiting: 1,
      },
    ];
    vi.spyOn(SessionService.prototype, "listAuthAlerts").mockResolvedValue({ alerts });
    const base = await fixture();
    const response = await fetch(`${base}/auth-alerts`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ alerts });
  });

  it("terminal-logins validate target union and 404 unknown id", async () => {
    const terminal = {
      id: "auth-login-host-codex",
      target: { host: "codex" as const },
      tmuxSession: "auth-login-host-codex",
      status: "running" as const,
      command: "codex login --device-auth",
    };
    const start = vi
      .spyOn(SessionService.prototype, "startTerminalLogin")
      .mockResolvedValue(terminal);
    const base = await fixture();
    for (const bad of [
      {},
      { host: "cursor" },
      { accountId: "a", host: "codex" },
      { accountId: "" },
    ]) {
      expect((await post(base, "/auth-terminal-logins", bad)).status).toBe(400);
    }
    expect(start).not.toHaveBeenCalled();
    const ok = await post(base, "/auth-terminal-logins", { host: "codex" });
    expect(await ok.json()).toEqual(terminal);
    expect(start).toHaveBeenCalledWith({ host: "codex" });
    await post(base, "/auth-terminal-logins", { accountId: "work" });
    expect(start).toHaveBeenLastCalledWith({ accountId: "work" });
    const missing = await fetch(`${base}/auth-terminal-logins/auth-login-nope`);
    expect(missing.status).toBe(404);
    const removed = await fetch(`${base}/auth-terminal-logins/auth-login-nope`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(404);
    vi.spyOn(SessionService.prototype, "stopTerminalLogin").mockResolvedValue();
    const stopped = await fetch(`${base}/auth-terminal-logins/auth-login-host-codex`, {
      method: "DELETE",
    });
    expect(await stopped.json()).toEqual({ stopped: "auth-login-host-codex" });
  });

  it("validates lease bodies before dispatch and passes the registration through", async () => {
    const leaseId = `lease_${"a".repeat(32)}`;
    const registration = {
      sessionId: leaseId,
      provider: "codex" as const,
      mode: "auto" as const,
      accountId: null,
      effectiveAccountId: "work",
      generation: 1,
      endpoint: "http://127.0.0.1:9911",
      token: "lease-routing-key",
    };
    const lease = vi
      .spyOn(SessionService.prototype, "leaseAuthorization")
      .mockResolvedValue(registration);
    const release = vi.spyOn(SessionService.prototype, "releaseAuthorization").mockResolvedValue();
    const base = await fixture();
    for (const body of [
      {},
      { provider: "claude", leaseId, ownerDir: "/tmp/owner" },
      { provider: "codex", leaseId, ownerDir: "/tmp/owner", accountId: "work" },
      { provider: "codex", leaseId },
    ])
      expect((await post(base, "/auth-leases", body)).status).toBe(400);
    expect(lease).not.toHaveBeenCalled();
    const issued = await post(base, "/auth-leases", {
      provider: "codex",
      leaseId,
      ownerDir: "/tmp/owner",
    });
    expect(issued.status).toBe(201);
    expect(await issued.json()).toEqual(registration);
    expect(lease).toHaveBeenCalledExactlyOnceWith("codex", leaseId, "/tmp/owner");
    const released = await fetch(`${base}/auth-leases/${leaseId}`, { method: "DELETE" });
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ released: leaseId });
    expect(release).toHaveBeenCalledExactlyOnceWith(leaseId);
  });

  it.each([
    new AuthorizationCooldownError("Cooling down", "codex", "2026-12-08T00:00:00.000Z"),
    new AuthorizationError("At most 32 authorization leases", 409),
    new AuthorizationError("No ready codex account to lease", 409),
    new AuthorizationError("Lease owner not running", 400),
  ])("round-trips lender refusal $message", async (refusal) => {
    const issue = vi
      .spyOn(SessionService.prototype, "leaseAuthorization")
      .mockRejectedValue(refusal);
    const release = vi.spyOn(SessionService.prototype, "releaseAuthorization");
    const base = await fixture();
    if (!directory) throw new Error("Missing test directory");
    const lease = new AuthLease(base, join(directory, "data"), join(directory, "config.yaml"));
    const leaseId = lease.leaseIdFor("fixture-session");
    const response = await post(base, "/auth-leases", {
      provider: "codex",
      leaseId,
      ownerDir: directory,
    });
    expect(response.status).toBe(refusal.statusCode);
    const typed = refusal instanceof AuthorizationCooldownError;
    expect(await response.json()).toEqual(typed ? refusal.payload : { error: refusal.message });
    const decoded = await lease
      .register("fixture-session", { preserveCooldown: true })
      .catch((error: unknown) => error);
    expect(decoded).toBeInstanceOf(AuthorizationCooldownError);
    expect(decoded).toMatchObject({
      provider: "codex",
      cooldownUntil: typed ? refusal.cooldownUntil : null,
    });
    expect(issue.mock.calls).toEqual([
      ["codex", leaseId, directory],
      ["codex", leaseId, directory],
    ]);
    expect(release).not.toHaveBeenCalled();
  });

  it.each([
    ["a session-shaped id", "agent-1", "/tmp/owner"],
    ["a relative owner dir", `lease_${"b".repeat(32)}`, "owner"],
    ["a non-normalized owner dir", `lease_${"b".repeat(32)}`, "/tmp/../tmp/owner"],
  ])("refuses a lease with %s before touching the proxy", async (_label, leaseId, ownerDir) => {
    const register = vi.spyOn(AuthProxy.prototype, "registerSession");
    const state = vi.spyOn(AuthProxy.prototype, "getState");
    const base = await fixture();
    const response = await post(base, "/auth-leases", { provider: "codex", leaseId, ownerDir });
    expect(response.status).toBe(400);
    expect(register).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
  });

  it("accepts Auto account selection without the legacy Claude-menu gate", async () => {
    const change = vi
      .spyOn(SessionService.prototype, "switchAuth")
      .mockResolvedValue({ id: "agent-1" } as SessionView);
    const base = await fixture();
    const response = await fetch(`${base}/sessions/agent-1/switch-auth`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: null }),
    });
    expect(response.status).toBe(200);
    expect(change).toHaveBeenCalledWith("agent-1", null, { reason: "manual", force: false });
  });

  it("clear-limit clears the cooldown for humans, 403 for agents, 404 for unknown ids", async () => {
    vi.spyOn(AuthAccounts.prototype, "read").mockReturnValue(account("claude"));
    const clear = vi
      .spyOn(AuthProxy.prototype, "clearCooldown")
      .mockResolvedValue({ cleared: true, active: false });
    const base = await fixture();
    const send = (id: string, headers: Record<string, string>, body: object = {}) =>
      fetch(`${base}/auth-accounts/${id}/clear-limit`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    for (const headers of [{ "x-spur-origin": "mcp" }, { "x-spur-caller-session": "agent-1" }]) {
      expect((await send("work", headers)).status).toBe(403);
    }
    expect(clear).not.toHaveBeenCalled();
    expect((await send("work", { "x-spur-origin": "ui" }, { force: true })).status).toBe(400);
    expect((await send("missing", { "x-spur-origin": "cli" })).status).toBe(404);
    const response = await send("work", { "x-spur-origin": "ui" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accountId: "work", cleared: true });
    expect(clear).toHaveBeenCalledExactlyOnceWith("work", null);
  });
});
