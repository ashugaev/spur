import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthorizationCooldownError, AuthorizationError } from "../../src/auth-accounts.js";
import {
  AuthProxy,
  newPreflightAuthorizationId,
  PrivateAuthorizationNotSubmittedError,
  type AuthSession,
} from "../../src/auth-proxy.js";
import { createTempDir } from "../helpers/common.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

describe("authorization proxy private control", () => {
  let proxy: AuthProxy | undefined;

  afterEach(() => {
    proxy?.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function installControlChild(
    handle: (
      request: { id: number; method: string },
      output: PassThrough,
      done: (error?: Error) => void,
    ) => void,
  ) {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new Writable({
        write(chunk: Buffer, _encoding, done) {
          const request = JSON.parse(chunk.toString()) as { id: number; method: string };
          handle(request, child.stdout, done);
        },
      }),
      kill: vi.fn(() => {
        child.emit("close", 1);
        return true;
      }),
    });
    vi.mocked(spawn).mockImplementation(() => {
      queueMicrotask(() =>
        child.stdout.write('{"event":"ready","endpoint":"http://127.0.0.1:45678"}\n'),
      );
      return child as unknown as ReturnType<typeof spawn>;
    });
    return child;
  }

  function childWithControl(handle: Parameters<typeof installControlChild>[0]) {
    const child = installControlChild(handle);
    proxy = new AuthProxy(
      "/fixture",
      () => ({
        state: { schema: 1, accounts: [], pools: {} },
        policy: { cooldownMinutes: 60, maxRotationsPerEpisode: 2 },
      }),
      () => "/fixture/auth-proxy",
      onRotated,
      onCooldownBlocked,
    );
    return child;
  }

  const onRotated = vi.fn();
  const onCooldownBlocked = vi.fn();

  it("reaps only abandoned Claude preview bindings during daemon recovery", async () => {
    const directory = await createTempDir("spur-preview-proxy-");
    proxy = new AuthProxy(
      directory,
      () => ({
        state: { schema: 1, accounts: [], pools: {} },
        policy: { cooldownMinutes: 60, maxRotationsPerEpisode: 2 },
      }),
      () => "/fixture/auth-proxy",
      onRotated,
      onCooldownBlocked,
    );
    const configure = vi.spyOn(proxy, "configure").mockResolvedValue(undefined);
    const previewId = newPreflightAuthorizationId();
    const binding = (sessionId: string, provider: AuthSession["provider"]): AuthSession => ({
      sessionId,
      provider,
      mode: "pinned",
      accountId: "fixture",
      effectiveAccountId: "fixture",
      generation: 1,
    });
    const state = vi.spyOn(proxy, "getState").mockResolvedValue({
      accounts: [],
      sessions: [
        binding(previewId, "claude"),
        binding("preflight-1", "claude"),
        binding(`lease_${"a".repeat(32)}`, "codex"),
        binding(newPreflightAuthorizationId(), "codex"),
      ],
    });
    const revoke = vi.spyOn(proxy, "revokeSession").mockResolvedValue(undefined);
    await proxy.recover();
    expect(configure).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
    await writeFile(join(directory, "auth-proxy-state.json"), "{}");
    await proxy.recover();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(previewId);
  });

  it("forwards cooldownBlocked events to the callback", async () => {
    childWithControl((request, output, done) => {
      if (request.method === "getState") {
        output.write('{"event":"cooldownBlocked","accountId":"acct-a"}\n');
      }
      reply(output, request, { accounts: [], sessions: [] });
      done();
    });
    await proxy!.getState();
    expect(onCooldownBlocked).toHaveBeenCalledExactlyOnceWith("acct-a");
  });

  it("rejects account_cooldown with AuthorizationCooldownError and keeps other codes plain", async () => {
    let code = "account_cooldown";
    childWithControl((request, output, done) => {
      if (request.method === "configure") reply(output, request, {});
      else
        output.write(
          `${JSON.stringify({ id: request.id, ok: false, error: { code, message: "no account is ready outside the shared cooldown" } })}\n`,
        );
      done();
    });
    const params = { sessionId: "s-1", provider: "codex" as const, accountId: null };
    const cooled = await proxy!.registerSession(params).catch((error: unknown) => error);
    expect(cooled).toBeInstanceOf(AuthorizationCooldownError);
    expect(cooled).toMatchObject({
      code: "account_cooldown",
      statusCode: 409,
      message: "no account is ready outside the shared cooldown",
    });
    code = "auth_unavailable";
    const plain = await proxy!.registerSession(params).catch((error: unknown) => error);
    expect(plain).toBeInstanceOf(AuthorizationError);
    expect(plain).not.toBeInstanceOf(AuthorizationCooldownError);
  });

  it("classifies setup refusal before private registration submission", async () => {
    const commands: string[] = [];
    childWithControl((request, output, done) => {
      commands.push(request.method);
      output.write(
        `${JSON.stringify({ id: request.id, ok: false, error: { code: "auth_unavailable", message: "setup refused" } })}\n`,
      );
      done();
    });
    assert(proxy);
    const params = { sessionId: "s-1", provider: "codex" as const, accountId: null };
    const failure = await proxy.registerPrivateSession(params).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PrivateAuthorizationNotSubmittedError);
    expect(failure).toMatchObject({
      message: "setup refused",
      cause: expect.any(AuthorizationError),
    });
    await expect(proxy.registerSession(params)).rejects.toBeInstanceOf(AuthorizationError);
    expect(commands).toEqual(["configure", "configure"]);
    await expect(proxy.readPrivateSessionRegistration(params.sessionId)).resolves.toBeUndefined();
  });

  it.each([true, false])(
    "reads a lost private registration result on the same stream (bound: %s)",
    async (bound) => {
      vi.useFakeTimers();
      const binding: AuthSession = {
        sessionId: "s-1",
        provider: "codex",
        mode: "auto",
        accountId: null,
        effectiveAccountId: "a",
        generation: 1,
      };
      const commands: string[] = [];
      childWithControl((request, output, done) => {
        commands.push(request.method);
        if (request.method === "configure") reply(output, request, {});
        if (request.method === "getState")
          reply(output, request, { accounts: [], sessions: bound ? [binding] : [] });
        done();
      });
      assert(proxy);
      const registration = proxy.registerPrivateSession({
        sessionId: binding.sessionId,
        provider: binding.provider,
        accountId: binding.accountId,
      });
      const timeout = expect(registration).rejects.toThrow("request timed out");
      await vi.advanceTimersByTimeAsync(30_000);
      await timeout;

      await expect(proxy.readPrivateSessionRegistration(binding.sessionId)).resolves.toEqual(
        bound ? binding : null,
      );
      proxy.forgetPrivateSessionRegistration(binding.sessionId);
      await expect(
        proxy.readPrivateSessionRegistration(binding.sessionId),
      ).resolves.toBeUndefined();
      expect(commands).toEqual(["configure", "registerSession", "getState"]);
    },
  );

  it("never uses a replacement child's state as proof for a private registration", async () => {
    const old = childWithControl((request, output, done) => {
      if (request.method === "configure") reply(output, request, {});
      else queueMicrotask(() => old.emit("close", 1));
      done();
    });
    assert(proxy);
    const params = { sessionId: "s-1", provider: "codex" as const, accountId: null };
    const failure = await proxy.registerPrivateSession(params).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: expect.stringContaining("disconnected") });
    expect(failure).not.toBeInstanceOf(PrivateAuthorizationNotSubmittedError);
    const commands: string[] = [];
    installControlChild((request, output, done) => {
      commands.push(request.method);
      reply(output, request, request.method === "getState" ? { accounts: [], sessions: [] } : {});
      done();
    });
    await expect(proxy.readPrivateSessionRegistration(params.sessionId)).resolves.toBeUndefined();
    expect(commands).toEqual([]);
    await expect(proxy.getState()).resolves.toEqual({ accounts: [], sessions: [] });
    await expect(proxy.readPrivateSessionRegistration(params.sessionId)).resolves.toBeUndefined();
    expect(commands).toEqual(["configure", "getState"]);
  });

  it("sends force only when true and clearCooldown with its wire shape", async () => {
    const sent: unknown[] = [];
    childWithControl((request, output, done) => {
      if (request.method !== "configure") sent.push(request);
      reply(
        output,
        request,
        request.method === "clearCooldown"
          ? { cleared: true, active: false }
          : {
              sessionId: "s-1",
              provider: "codex",
              mode: "auto",
              accountId: null,
              effectiveAccountId: "a",
              generation: 1,
              endpoint: "http://127.0.0.1:45678/",
              token: "t",
            },
      );
      done();
    });
    const params = { sessionId: "s-1", provider: "codex" as const, accountId: null };
    await proxy!.registerSession(params);
    await proxy!.registerSession(params, true);
    await expect(proxy!.clearCooldown("a", "2026-12-01T10:00:00.000Z")).resolves.toEqual({
      cleared: true,
      active: false,
    });
    await proxy!.clearCooldown("a", null);
    expect(sent).toEqual([
      { id: expect.any(Number), method: "registerSession", params },
      { id: expect.any(Number), method: "registerSession", params: { ...params, force: true } },
      {
        id: expect.any(Number),
        method: "clearCooldown",
        params: { accountId: "a", observedAt: "2026-12-01T10:00:00.000Z" },
      },
      {
        id: expect.any(Number),
        method: "clearCooldown",
        params: { accountId: "a", observedAt: null },
      },
    ]);
  });

  it("forwards companion rotation events without treating them as responses", async () => {
    childWithControl((request, output, done) => {
      if (request.method === "getState") {
        output.write(
          '{"event":"rotated","sessionId":"s-1","provider":"codex","fromAccountId":"a","toAccountId":"b","generation":3}\n',
        );
      }
      const result = request.method === "configure" ? {} : { accounts: [], sessions: [] };
      output.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      done();
    });
    await expect(proxy!.getState()).resolves.toEqual({ accounts: [], sessions: [] });
    expect(onRotated).toHaveBeenCalledExactlyOnceWith({
      sessionId: "s-1",
      provider: "codex",
      fromAccountId: "a",
      toAccountId: "b",
      generation: 3,
    });
  });

  it("BrokenControlPipe rejects pending work without an unhandled stream error", async () => {
    const child = childWithControl((request, output, done) => {
      if (request.method === "configure") {
        output.write(`${JSON.stringify({ id: request.id, ok: true, result: {} })}\n`);
        done();
      } else {
        done(Object.assign(new Error("closed pipe"), { code: "EPIPE" }));
      }
    });
    await expect(proxy!.getState()).rejects.toThrow("disconnected");
    await setImmediate();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("validates account summaries and strips unexpected secret fields", async () => {
    childWithControl((request, output, done) => {
      const result =
        request.method === "configure"
          ? {}
          : {
              accounts: [{ id: "a", provider: "claude", status: "ready", accessToken: "secret" }],
              sessions: [],
            };
      output.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      done();
    });
    expect(await proxy!.getState()).toEqual({
      accounts: [{ id: "a", provider: "claude", status: "ready" }],
      sessions: [],
    });
  });

  it("parses account identity and strips secret keys inside it", async () => {
    childWithControl((request, output, done) => {
      const result =
        request.method === "configure"
          ? {}
          : {
              accounts: [
                {
                  id: "a",
                  provider: "claude",
                  status: "ready",
                  identity: {
                    email: "a@x.com",
                    organizationName: "Org",
                    organizationId: "org-1",
                    plan: "pro",
                    keyHint: "7Q2c",
                    api_key: "secret",
                    access_token: "secret",
                  },
                },
              ],
              sessions: [],
            };
      output.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      done();
    });
    const state = await proxy!.getState();
    expect(state.accounts[0]?.identity).toEqual({
      email: "a@x.com",
      organizationName: "Org",
      organizationId: "org-1",
      plan: "pro",
      keyHint: "7Q2c",
    });
  });

  it("sends getUsage as a typed request and rejects a body over 64 KiB", async () => {
    const sent: unknown[] = [];
    let body = '{"five_hour":{}}';
    childWithControl((request, output, done) => {
      if (request.method !== "configure") sent.push(request);
      reply(output, request, {
        usage: [{ accountId: "a", status: "ok", httpStatus: 200, body, token: "secret" }],
      });
      done();
    });
    await expect(proxy!.getUsage(["a"])).resolves.toEqual([
      { accountId: "a", status: "ok", httpStatus: 200, body: '{"five_hour":{}}' },
    ]);
    expect(sent).toEqual([
      { id: expect.any(Number), method: "getUsage", params: { accountIds: ["a"] } },
    ]);
    body = "x".repeat(65537);
    await expect(proxy!.getUsage(["a"])).rejects.toThrow();
  });

  it("rejects malformed provider output instead of treating files as ready", async () => {
    childWithControl((request, output, done) => {
      output.write(
        `${JSON.stringify({ id: request.id, ok: true, result: request.method === "configure" ? {} : { accounts: [{ id: "a", provider: "claude", status: "file-exists" }], sessions: [] } })}\n`,
      );
      done();
    });
    await expect(proxy!.getState()).rejects.toThrow();
  });

  const reply = (
    output: PassThrough,
    request: { id: number; method: string },
    result: unknown,
  ): void => {
    const value = request.method === "configure" ? {} : result;
    output.write(`${JSON.stringify({ id: request.id, ok: true, result: value })}\n`);
  };

  it("parses method, stage, errorCode, busy and brokenAt; rejects unknown values", async () => {
    let next: unknown;
    childWithControl((request, output, done) => {
      reply(output, request, next);
      done();
    });
    next = {
      accountId: "a",
      status: "failed",
      method: "api_key",
      stage: "verifying",
      errorCode: "key_rejected",
      error: "Rejected",
    };
    await expect(proxy!.loginStatus("a")).resolves.toEqual(next);
    for (const [errorCode, error] of [
      ["code_rejected", "Provider rejected the sign-in code (HTTP 400)"],
      ["provider_blocked", "Provider blocked the sign-in request (HTTP 403)"],
      ["duplicate", "This account is already saved; select its existing profile"],
    ] as const) {
      next = { accountId: "a", status: "failed", errorCode, error };
      await expect(proxy!.loginStatus("a")).resolves.toEqual(next);
    }
    next = { accountId: "a", status: "busy" };
    await expect(proxy!.importNativeLogin("a", "claude")).resolves.toEqual(next);
    next = {
      accounts: [
        {
          id: "a",
          provider: "codex",
          status: "sign-in-required",
          credential: "api_key",
          brokenAt: "2026-11-16T10:00:00Z",
        },
      ],
      sessions: [],
    };
    await expect(proxy!.getState()).resolves.toEqual(next);
    for (const bad of [
      { accountId: "a", status: "ready", errorCode: "boom" },
      { accountId: "a", status: "ready", stage: "done" },
      { accountId: "a", status: "ready", method: "magic" },
      { accountId: "a", status: "waiting" },
    ]) {
      next = bad;
      await expect(proxy!.loginStatus("a")).rejects.toThrow();
    }
    next = {
      accounts: [{ id: "a", provider: "claude", status: "busy" }],
      sessions: [],
    };
    await expect(proxy!.getState()).rejects.toThrow();
  });

  it("sends login method, setApiKey and importNativeLogin as typed requests", async () => {
    const sent: unknown[] = [];
    childWithControl((request, output, done) => {
      if (request.method !== "configure") sent.push(request);
      reply(output, request, { accountId: "a", status: "pending" });
      done();
    });
    await proxy!.login("a", "codex", "browser");
    await proxy!.setApiKey("a", "claude", "sk-fixture-key");
    await proxy!.importNativeLogin("a", "codex");
    expect(sent).toEqual([
      {
        id: expect.any(Number),
        method: "login",
        params: { accountId: "a", provider: "codex", method: "browser" },
      },
      {
        id: expect.any(Number),
        method: "setApiKey",
        params: { accountId: "a", provider: "claude", apiKey: "sk-fixture-key" },
      },
      {
        id: expect.any(Number),
        method: "importNativeLogin",
        params: { accountId: "a", provider: "codex" },
      },
    ]);
  });
});
