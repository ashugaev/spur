import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthorizationCooldownError } from "../../src/auth-accounts.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { SessionRateLimitedError, SessionService } from "../../src/session-service.js";
import { withSendOutcome } from "../../src/send-outcome.js";
import type { SessionView } from "../../src/types.js";
import { findFreePort } from "../helpers/common.js";

describe("usage limit override HTTP boundary", () => {
  let server: StartedServer | undefined;
  let directory: string | undefined;

  afterEach(async () => {
    await server?.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function fixture(): Promise<string> {
    directory = await mkdtemp(join(tmpdir(), "spur-quota-http-"));
    const port = await findFreePort();
    const config = join(directory, "config.yaml");
    await writeFile(
      config,
      `server: {host: 127.0.0.1, port: ${port}}\ndataDir: ${join(directory, "data")}\nworktreeDir: ${join(directory, "worktrees")}\n`,
    );
    server = await startServer(config, { info: () => undefined, warn: () => undefined });
    return `http://127.0.0.1:${port}`;
  }

  const view = { id: "demo-1" } as SessionView;
  const post = (url: string, body: object, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const agentHeaders = [{ "x-spur-origin": "mcp" }, { "x-spur-caller-session": "demo-2" }];

  it("refuses forceQuota from agent callers on every route and accepts it from ui and cli", async () => {
    const spawn = vi.spyOn(SessionService.prototype, "spawnFromRequest").mockResolvedValue(view);
    const send = vi.spyOn(SessionService.prototype, "sendFromRequest").mockResolvedValue(view);
    const restore = vi.spyOn(SessionService.prototype, "restore").mockResolvedValue(view);
    const reopen = vi.spyOn(SessionService.prototype, "reopen").mockResolvedValue(view);
    const respawn = vi.spyOn(SessionService.prototype, "respawn").mockResolvedValue(view);
    const base = await fixture();
    const routes = [
      ["/sessions", { project: "p", forceQuota: true }],
      ["/sessions/background", { project: "p", forceQuota: true }],
      ["/sessions/demo-1/send", { message: "hi", forceQuota: true }],
      ["/sessions/demo-1/restore", { forceQuota: true }],
      ["/sessions/demo-1/reopen", { forceQuota: true }],
      ["/sessions/demo-1/respawn", { forceQuota: true }],
    ] as const;
    for (const headers of agentHeaders) {
      for (const [path, body] of routes) {
        const response = await post(`${base}${path}`, body, headers);
        expect(response.status, path).toBe(403);
        expect(await response.json()).toEqual({
          error: "Agent session cannot override a usage limit",
        });
      }
    }
    for (const spy of [spawn, send, restore, reopen, respawn]) expect(spy).not.toHaveBeenCalled();
    for (const origin of ["ui", "cli"]) {
      for (const [path, body] of routes) {
        expect((await post(`${base}${path}`, body, { "x-spur-origin": origin })).status).toBe(
          path.startsWith("/sessions/demo-1") ? 200 : 201,
        );
      }
    }
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ forceQuota: true }), "foreground");
    expect(send).toHaveBeenCalledWith("demo-1", expect.objectContaining({ forceQuota: true }), {
      human: true,
    });
    expect(restore).toHaveBeenCalledWith(
      "demo-1",
      expect.objectContaining({ forceQuota: true }),
      expect.anything(),
    );
    expect(reopen).toHaveBeenCalledWith("demo-1", { forceQuota: true });
    expect(respawn).toHaveBeenCalledWith("demo-1", { forceQuota: true });
    expect(
      (await post(`${base}/sessions/demo-1/send`, { message: "hi" }, agentHeaders[0])).status,
    ).toBe(200);
  });

  it("sends typed account_cooldown and session_rate_limited payloads", async () => {
    vi.spyOn(SessionService.prototype, "spawnFromRequest").mockRejectedValue(
      new AuthorizationCooldownError(
        "no account is ready outside the shared cooldown",
        "claude",
        "2026-12-01T19:41:00Z",
      ),
    );
    vi.spyOn(SessionService.prototype, "sendFromRequest").mockRejectedValue(
      new SessionRateLimitedError("Session demo-1 is rate limited", "demo-1", null),
    );
    const base = await fixture();
    const spawn = await post(`${base}/sessions`, { project: "p" });
    expect(spawn.status).toBe(409);
    expect(await spawn.json()).toEqual({
      code: "account_cooldown",
      error: "no account is ready outside the shared cooldown",
      provider: "claude",
      cooldownUntil: "2026-12-01T19:41:00Z",
    });
    const send = await post(`${base}/sessions/demo-1/send`, { message: "hi", queue: false });
    expect(send.status).toBe(409);
    expect(await send.json()).toEqual({
      code: "session_rate_limited",
      error: "Session demo-1 is rate limited",
      sessionId: "demo-1",
      resetAt: null,
    });
  });

  it.each(["queued", "unknown"] as const)(
    "send outcome preserves %s evidence and the specialized HTTP status and fields",
    async (kind) => {
      vi.spyOn(SessionService.prototype, "sendFromRequest").mockRejectedValue(
        withSendOutcome(new SessionRateLimitedError("late quota read", "demo-1", null), { kind }),
      );
      const base = await fixture();
      const response = await post(`${base}/sessions/demo-1/send`, { message: "once" });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        code: "session_rate_limited",
        error: "late quota read",
        sessionId: "demo-1",
        resetAt: null,
        sendOutcome: { kind },
      });
    },
  );

  it("routes only keyed plain sends through the dedicated held admission endpoint", async () => {
    const held = vi.spyOn(SessionService.prototype, "sendHeldFromRequest").mockResolvedValue({
      sessionId: "demo-1",
      queued: true,
      holdForConsent: "lane-1",
    });
    const ordinary = vi.spyOn(SessionService.prototype, "sendFromRequest");
    const base = await fixture();
    const url = `${base}/sessions/demo-1/send-held`;
    const request = { message: "Review receipt", holdForConsent: "lane-1" };
    for (const field of ["attachments", "queue", "interrupt", "forceQuota", "wakeIfStopped"]) {
      expect((await post(url, { ...request, [field]: true })).status).toBe(400);
    }
    expect(held).not.toHaveBeenCalled();
    const response = await post(url, request, agentHeaders[1]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sessionId: "demo-1",
      queued: true,
      holdForConsent: "lane-1",
    });
    expect(held).toHaveBeenCalledExactlyOnceWith("demo-1", request);
    expect(ordinary).not.toHaveBeenCalled();
  });

  it("rejects malformed quota overrides on every override route before dispatch", async () => {
    const spies = [
      vi.spyOn(SessionService.prototype, "spawnFromRequest").mockResolvedValue(view),
      vi.spyOn(SessionService.prototype, "sendFromRequest").mockResolvedValue(view),
      vi.spyOn(SessionService.prototype, "restore").mockResolvedValue(view),
      vi.spyOn(SessionService.prototype, "reopen").mockResolvedValue(view),
      vi.spyOn(SessionService.prototype, "respawn").mockResolvedValue(view),
    ];
    const base = await fixture();
    const routes = [
      ["/sessions", { projectId: "demo", prompt: "hi", forceQuota: "true" }],
      ["/sessions/background", { projectId: "demo", prompt: "hi", forceQuota: "true" }],
      ["/sessions/demo-1/send", { message: "hi", forceQuota: "true" }],
      ["/sessions/demo-1/restore", { forceQuota: "true" }],
      ["/sessions/demo-1/reopen", { forceQuota: 1 }],
      ["/sessions/demo-1/respawn", { forceQuota: "true" }],
    ] as const;
    for (const headers of [{}, ...agentHeaders]) {
      for (const [path, body] of routes) {
        const response = await post(`${base}${path}`, body, headers);
        expect(response.status, path).toBe(400);
        expect(await response.json(), path).toEqual({ error: "forceQuota must be a boolean" });
      }
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
