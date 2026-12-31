import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthorizationCooldownError, AuthorizationError } from "../../src/auth-accounts.js";
import {
  AUTH_LEASE_CAPACITY_REFUSAL,
  AUTH_LEASE_OWNER_NOT_RUNNING,
  AuthLease,
  NO_READY_CODEX_LEASE_ACCOUNT,
  ownerAlive,
  readAuthLeaseStore,
  writeAuthLeaseStore,
} from "../../src/auth-lease.js";

const paths: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "spur-lease-"));
  paths.push(path);
  return path;
}

function fixture(): { dataDir: string; configPath: string; ownerDir: string } {
  const ownerDir = directory();
  const dataDir = join(ownerDir, "data");
  mkdirSync(dataDir);
  const configPath = join(ownerDir, "config.yaml");
  writeFileSync(configPath, "");
  return { dataDir, configPath, ownerDir };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function registration(sessionId: string): Record<string, unknown> {
  return {
    sessionId,
    provider: "codex",
    mode: "auto",
    accountId: null,
    effectiveAccountId: "host-primary",
    generation: 1,
    endpoint: "http://127.0.0.1:9911",
    token: "lease-routing-key",
  };
}

async function listen(path: string): Promise<Server> {
  const server = createServer((socket) => socket.destroy());
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return server;
}

describe("AuthLease client", () => {
  it("derives a stable lease id per data dir and session", () => {
    const one = fixture();
    const two = fixture();
    const lease = new AuthLease("http://127.0.0.1:4320", one.dataDir, one.configPath);
    const id = lease.leaseIdFor("sp-1");
    expect(id).toMatch(/^lease_[0-9a-f]{32}$/);
    expect(lease.leaseIdFor("sp-1")).toBe(id);
    expect(lease.leaseIdFor("sp-2")).not.toBe(id);
    expect(
      new AuthLease("http://127.0.0.1:4320", two.dataDir, two.configPath).leaseIdFor("sp-1"),
    ).not.toBe(id);
  });

  it("posts provider, lease id and owner dir and maps the binding to the local session", async () => {
    const { dataDir, configPath, ownerDir } = fixture();
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { leaseId: string };
      return json(201, registration(body.leaseId));
    });
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    const result = await lease.register("sp-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("http://127.0.0.1:4320/auth-leases");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      provider: "codex",
      leaseId: lease.leaseIdFor("sp-1"),
      ownerDir,
    });
    expect(result).toMatchObject({
      sessionId: "sp-1",
      provider: "codex",
      endpoint: "http://127.0.0.1:9911",
      token: "lease-routing-key",
    });
  });

  it("registers and revokes the captured identity after the instance paths change", async () => {
    const original = fixture();
    const replacement = fixture();
    const leaseUrl = "http://127.0.0.1:4320";
    const sessionId = "sp-1";
    const initial = new AuthLease(leaseUrl, original.dataDir, original.configPath);
    const capturedOwnerDir = initial.ownerDir();
    const capturedLeaseId = initial.leaseIdFor(sessionId);
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "DELETE") return json(200, { released: capturedLeaseId });
      const { leaseId } = JSON.parse(String(init?.body)) as { leaseId: string };
      return json(201, registration(leaseId));
    });
    const lease = new AuthLease(leaseUrl, replacement.dataDir, replacement.configPath, fetchMock);
    await expect(
      lease.register(sessionId, {
        capturedLeaseId,
        capturedOwnerDir,
        durableCleanup: true,
        preserveCooldown: true,
      }),
    ).resolves.toMatchObject({ sessionId, leaseUrl });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      provider: "codex",
      ownerDir: original.ownerDir,
      leaseId: capturedLeaseId,
    });

    await lease.revoke(sessionId, capturedLeaseId);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(`${leaseUrl}/auth-leases/${capturedLeaseId}`);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "DELETE", redirect: "error" });
    expect(lease.leaseIdFor(sessionId)).not.toBe(capturedLeaseId);
    expect(lease.ownerDir()).not.toBe(capturedOwnerDir);
  });

  it("rejects malformed captured identity before contacting the lender", async () => {
    const { configPath, dataDir } = fixture();
    const fetchMock = vi.fn<typeof fetch>();
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    await expect(lease.register("sp-1", { capturedOwnerDir: "relative" })).rejects.toThrow(
      "owner directory must be absolute and normalized",
    );
    await expect(lease.revoke("sp-1", "untrusted/lease-id")).rejects.toThrow(
      "Invalid captured authorization lease id",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([404, 409, 400])("rejects HTTP %i without a release call", async (status) => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>(async () =>
      json(status, { error: "No ready codex account" }),
    );
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    const failure = await lease.register("sp-1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AuthorizationError);
    expect((failure as Error).message).toContain(`HTTP ${status}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([null, "2026-12-08T00:00:00.000Z"])(
    "preserves a hosted cooldown with deadline %s only for opted-in binds",
    async (cooldownUntil) => {
      const { dataDir, configPath } = fixture();
      const provider = cooldownUntil ? "codex" : null;
      const fetchMock = vi.fn<typeof fetch>(async () =>
        json(409, { code: "account_cooldown", error: "Cooling down", provider, cooldownUntil }),
      );
      const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
      const cooled = await lease
        .register("sp-1", { preserveCooldown: true })
        .catch((error: unknown) => error);
      expect(cooled).toBeInstanceOf(AuthorizationCooldownError);
      expect(cooled).toMatchObject({ provider, cooldownUntil });
      const ordinary = await lease.register("sp-1").catch((error: unknown) => error);
      expect(ordinary).toBeInstanceOf(AuthorizationError);
      expect(ordinary).not.toBeInstanceOf(AuthorizationCooldownError);
      expect((ordinary as Error).message).toBe(
        "Host authorization lease refused: HTTP 409: Cooling down",
      );
      expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST"]);
    },
  );

  it.each([
    [409, NO_READY_CODEX_LEASE_ACCOUNT],
    [409, AUTH_LEASE_CAPACITY_REFUSAL],
    [400, AUTH_LEASE_OWNER_NOT_RUNNING],
  ])("preserves exact legacy refusal %s %s only for opted-in binds", async (status, error) => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>(async () => json(status, { error }));
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    const cooldown = await lease
      .register("sp-1", { preserveCooldown: true, durableCleanup: true })
      .catch((error: unknown) => error);
    expect(cooldown).toBeInstanceOf(AuthorizationCooldownError);
    expect(cooldown).toMatchObject({ provider: "codex", cooldownUntil: null });
    const ordinary = await lease.register("sp-1").catch((error: unknown) => error);
    expect(ordinary).toBeInstanceOf(AuthorizationError);
    expect(ordinary).not.toBeInstanceOf(AuthorizationCooldownError);
    expect(ordinary).toHaveProperty(
      "message",
      `Host authorization lease refused: HTTP ${status}: ${error}`,
    );
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST"]);
    expect(fetchMock.mock.calls.map(([, init]) => init?.redirect)).toEqual(["error", undefined]);
  });

  it.each([
    [404, { error: NO_READY_CODEX_LEASE_ACCOUNT }],
    [500, { error: NO_READY_CODEX_LEASE_ACCOUNT }],
    [409, { error: `${NO_READY_CODEX_LEASE_ACCOUNT}.` }],
    [409, { error: NO_READY_CODEX_LEASE_ACCOUNT, retryable: true }],
    [409, [NO_READY_CODEX_LEASE_ACCOUNT]],
    [400, { error: AUTH_LEASE_CAPACITY_REFUSAL }],
    [409, { error: AUTH_LEASE_OWNER_NOT_RUNNING }],
    [500, { error: AUTH_LEASE_CAPACITY_REFUSAL }],
    [400, { error: "Lease owner not running yet" }],
    [400, { error: AUTH_LEASE_OWNER_NOT_RUNNING, retryable: true }],
    [400, { error: "Owner directory is malformed" }],
  ])("keeps near-match legacy refusals generic (%s %j)", async (status, body) => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>(async () => json(status, body));
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    const failure = await lease
      .register("sp-1", { preserveCooldown: true, durableCleanup: true })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AuthorizationError);
    expect(failure).not.toBeInstanceOf(AuthorizationCooldownError);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST"]);
  });

  it.each([
    [400, "codex", null],
    [409, "claude", null],
    [409, "codex", "invalid date"],
  ] as const)(
    "keeps nonmatching cooldown responses generic (%s %s %s)",
    async (status, provider, cooldownUntil) => {
      const { dataDir, configPath } = fixture();
      const fetchMock = vi.fn<typeof fetch>(async () =>
        json(status, { code: "account_cooldown", error: "Cooldown", provider, cooldownUntil }),
      );
      const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
      const error = await lease
        .register("sp-1", { preserveCooldown: true })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(AuthorizationError);
      expect(error).not.toBeInstanceOf(AuthorizationCooldownError);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["non-loopback endpoint", { endpoint: "http://10.0.0.1:9911" }],
    ["other lease id", { sessionId: "lease_00000000000000000000000000000000" }],
    ["missing token", { token: undefined }],
  ])("releases the same lease once after an invalid 2xx body (%s)", async (_label, patch) => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "DELETE") return json(200, {});
      const body = JSON.parse(String(init?.body)) as { leaseId: string };
      return json(201, { ...registration(body.leaseId), ...patch });
    });
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    await expect(lease.register("sp-1")).rejects.toThrow("invalid registration");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("DELETE");
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      `http://127.0.0.1:4320/auth-leases/${lease.leaseIdFor("sp-1")}`,
    );
  });

  it("releases after a network failure and keeps the lease error when release fails too", async () => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      throw new Error(init?.method === "DELETE" ? "release down" : "The operation timed out");
    });
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    await expect(lease.register("sp-1")).rejects.toThrow(
      "Host authorization lease unreachable: The operation timed out",
    );
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "DELETE"]);
  });

  it("leaves cleanup to the durable caller after an ambiguous captured POST", async () => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error("response lost");
    });
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    const error = await lease
      .register("sp-1", {
        capturedOwnerDir: lease.ownerDir(),
        capturedLeaseId: lease.leaseIdFor("sp-1"),
        durableCleanup: true,
        preserveCooldown: true,
      })
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(AuthorizationError);
    expect(error).not.toBeInstanceOf(AuthorizationCooldownError);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST"]);
  });

  it("revokes with DELETE and tolerates 404 only", async () => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>(async () => json(404, { error: "Not found" }));
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    await lease.revoke("sp-1");
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `http://127.0.0.1:4320/auth-leases/${lease.leaseIdFor("sp-1")}`,
    );
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty("redirect");
    fetchMock.mockResolvedValueOnce(json(500, { error: "boom" }));
    await expect(lease.revoke("sp-1")).rejects.toThrow("HTTP 500");
  });

  it("requires a captured lease release result from the original lender", async () => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>();
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    const leaseId = lease.leaseIdFor("sp-1");
    const release = () => lease.revoke("sp-1", leaseId);

    fetchMock.mockRejectedValueOnce(new Error("Redirect refused"));
    await expect(release()).rejects.toThrow("Redirect refused");
    const forwarded = json(200, { released: leaseId });
    Object.defineProperty(forwarded, "redirected", { value: true });
    fetchMock.mockResolvedValueOnce(forwarded);
    await expect(release()).rejects.toThrow("Host authorization lease release followed a redirect");
    fetchMock.mockResolvedValueOnce(json(302, {}));
    await expect(release()).rejects.toThrow("HTTP 302");
    fetchMock.mockResolvedValueOnce(json(404, { error: "Not found" }));
    await expect(release()).rejects.toThrow("HTTP 404");
    expect(fetchMock.mock.calls).toHaveLength(4);
    expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
  });

  it("requires an exact HTTP 200 JSON receipt for the captured lease", async () => {
    const { dataDir, configPath } = fixture();
    const fetchMock = vi.fn<typeof fetch>();
    const lease = new AuthLease("http://127.0.0.1:4320", dataDir, configPath, fetchMock);
    const leaseId = lease.leaseIdFor("sp-1");
    const release = () => lease.revoke("sp-1", leaseId);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(release()).rejects.toThrow("HTTP 204");
    for (const response of [
      json(200, {}),
      json(200, { released: "other" }),
      json(200, { released: leaseId, details: {} }),
      new Response("{"),
    ]) {
      fetchMock.mockResolvedValueOnce(response);
      await expect(release()).rejects.toThrow(
        "Host authorization lease release returned an invalid receipt",
      );
    }
    fetchMock.mockResolvedValueOnce(json(200, { released: leaseId }));
    await expect(release()).resolves.toBeUndefined();
  });
});

describe("lease owner probe", () => {
  it("reports a listening owner socket alive", async () => {
    const ownerDir = directory();
    await listen(join(ownerDir, "owner.sock"));
    expect(await ownerAlive(ownerDir)).toBe("alive");
  });

  it("reports a stale socket file, a missing file and a regular file dead", async () => {
    const stale = directory();
    const server = await listen(join(stale, "owner.sock"));
    servers.splice(servers.indexOf(server), 1);
    // A SIGKILLed owner leaves its socket file behind: keep the inode across close.
    const leftover = join(stale, "kept.sock");
    linkSync(join(stale, "owner.sock"), leftover);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    renameSync(leftover, join(stale, "owner.sock"));
    expect(lstatSync(join(stale, "owner.sock")).isSocket()).toBe(true);
    expect(await ownerAlive(stale)).toBe("dead");
    const regular = directory();
    writeFileSync(join(regular, "owner.sock"), "");
    expect(await ownerAlive(regular)).toBe("dead");
    expect(await ownerAlive(directory())).toBe("dead");
    expect(await ownerAlive(join(regular, "owner.sock"))).toBe("dead");
  });

  it.skipIf(process.getuid?.() === 0)("reports an unreadable owner dir unknown", async () => {
    const parent = directory();
    const ownerDir = join(parent, "owner");
    mkdirSync(ownerDir);
    await listen(join(ownerDir, "owner.sock"));
    chmodSync(ownerDir, 0o000);
    try {
      expect(await ownerAlive(ownerDir)).toBe("unknown");
    } finally {
      chmodSync(ownerDir, 0o700);
    }
  });
});

describe("lease store", () => {
  it("round-trips with mode 0600 and reads absent as null", () => {
    const dataDir = directory();
    expect(readAuthLeaseStore(dataDir)).toBeNull();
    const store = {
      schema: 1 as const,
      leases: {
        lease_0123456789abcdef0123456789abcdef: {
          provider: "codex" as const,
          ownerDir: "/tmp/owner",
          createdAt: "2026-12-08T00:00:00.000Z",
        },
      },
    };
    writeAuthLeaseStore(dataDir, store);
    expect(readAuthLeaseStore(dataDir)).toEqual(store);
    expect(statSync(join(dataDir, "auth-leases.json")).mode & 0o777).toBe(0o600);
  });

  it.each(["{", '{"schema":1,"leases":{"sp-1":{}}}'])("rejects invalid content %s", (content) => {
    const dataDir = directory();
    writeFileSync(join(dataDir, "auth-leases.json"), content);
    expect(() => readAuthLeaseStore(dataDir)).toThrow("Invalid authorization lease store");
  });
});
