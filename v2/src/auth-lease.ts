import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { AuthorizationCooldownError, AuthorizationError } from "./auth-accounts.js";
import { registrationSchema, type AuthRegistration } from "./auth-proxy.js";

/** Host-issued companion binding ids; never a session id. */
export const AUTH_LEASE_ID_PATTERN = /^lease_[0-9a-f]{32}$/;
export const MAX_AUTH_LEASES = 32;
export const NO_READY_CODEX_LEASE_ACCOUNT = "No ready codex account to lease";
export const AUTH_LEASE_CAPACITY_REFUSAL = `At most ${MAX_AUTH_LEASES} authorization leases`;
export const AUTH_LEASE_OWNER_NOT_RUNNING = "Lease owner not running";
const REQUEST_TIMEOUT_MS = 10_000;
const RELEASE_TIMEOUT_MS = 2_000;
const OWNER_PROBE_TIMEOUT_MS = 1_000;
const STORE_FILE = "auth-leases.json";

const cooldownSchema = z.object({
  code: z.literal("account_cooldown"),
  error: z.string(),
  provider: z.literal("codex").nullish(),
  cooldownUntil: z.iso.datetime({ offset: true }).nullish(),
});
const legacyRefusalSchema = z
  .object({
    error: z.enum([
      NO_READY_CODEX_LEASE_ACCOUNT,
      AUTH_LEASE_CAPACITY_REFUSAL,
      AUTH_LEASE_OWNER_NOT_RUNNING,
    ]),
  })
  .strict();
const releaseReceiptSchema = z.object({ released: z.string() }).strict();

const storeSchema = z
  .object({
    schema: z.literal(1),
    leases: z.record(
      z.string().regex(AUTH_LEASE_ID_PATTERN),
      z
        .object({ provider: z.literal("codex"), ownerDir: z.string(), createdAt: z.string() })
        .strict(),
    ),
  })
  .strict();
export type AuthLeaseStore = z.infer<typeof storeSchema>;

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Null when no lease was ever issued; invalid content throws. */
export function readAuthLeaseStore(dataDir: string): AuthLeaseStore | null {
  let raw: string;
  try {
    raw = readFileSync(join(dataDir, STORE_FILE), "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid authorization lease store");
  }
  const result = storeSchema.safeParse(parsed);
  if (!result.success) throw new Error("Invalid authorization lease store");
  return result.data;
}

export function writeAuthLeaseStore(dataDir: string, store: AuthLeaseStore): void {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, STORE_FILE);
  const temporary = `${path}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

export function withoutAuthLeases(
  store: AuthLeaseStore,
  leaseIds: readonly string[],
): AuthLeaseStore {
  return {
    ...store,
    leases: Object.fromEntries(
      Object.entries(store.leases).filter(([leaseId]) => !leaseIds.includes(leaseId)),
    ),
  };
}

/** Probes the isolated owner socket; only a refused or absent socket is dead. */
export async function ownerAlive(ownerDir: string): Promise<"alive" | "dead" | "unknown"> {
  const path = join(ownerDir, "owner.sock");
  try {
    if (!(await lstat(path)).isSocket()) return "dead";
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" || code === "ENOTDIR" ? "dead" : "unknown";
  }
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const finish = (result: "alive" | "dead" | "unknown"): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish("unknown"), OWNER_PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish("alive"));
    socket.once("error", (error) => {
      const code = errorCode(error);
      finish(code === "ECONNREFUSED" || code === "ENOENT" ? "dead" : "unknown");
    });
  });
}

/** Client for a lending daemon's /auth-leases routes. Holds no credential. */
export class AuthLease {
  constructor(
    readonly leaseUrl: string,
    private readonly dataDir: string,
    private readonly configPath: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  leaseIdFor(sessionId: string): string {
    const digest = createHash("sha256")
      .update(`${realpathSync(this.dataDir)}\0${sessionId}`)
      .digest("hex");
    return `lease_${digest.slice(0, 32)}`;
  }

  ownerDir(): string {
    return dirname(realpathSync(this.configPath));
  }

  async register(
    sessionId: string,
    {
      preserveCooldown = false,
      durableCleanup = false,
      capturedOwnerDir,
      capturedLeaseId,
    }: {
      preserveCooldown?: boolean;
      durableCleanup?: boolean;
      capturedOwnerDir?: string;
      capturedLeaseId?: string;
    } = {},
  ): Promise<AuthRegistration> {
    const leaseId = this.bindingId(sessionId, capturedLeaseId);
    if (
      capturedOwnerDir !== undefined &&
      (!isAbsolute(capturedOwnerDir) || resolve(capturedOwnerDir) !== capturedOwnerDir)
    ) {
      throw new AuthorizationError(
        "Authorization lease owner directory must be absolute and normalized",
        400,
      );
    }
    let response: Response;
    try {
      response = await this.fetchImpl(new URL("/auth-leases", this.leaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(preserveCooldown ? { redirect: "error" as const } : {}),
        body: JSON.stringify({
          provider: "codex",
          leaseId,
          ownerDir: capturedOwnerDir ?? this.ownerDir(),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (!durableCleanup) await this.releaseQuietly(leaseId);
      throw new AuthorizationError(`Host authorization lease unreachable: ${errorMessage(error)}`);
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const detail =
        typeof body === "object" &&
        body !== null &&
        "error" in body &&
        typeof body.error === "string"
          ? `: ${body.error.slice(0, 200)}`
          : "";
      const message = `Host authorization lease refused: HTTP ${response.status}${detail}`;
      if (preserveCooldown && response.status === 409) {
        const cooldown = cooldownSchema.safeParse(body);
        if (cooldown.success)
          throw new AuthorizationCooldownError(
            message,
            cooldown.data.provider ?? null,
            cooldown.data.cooldownUntil ?? null,
          );
      }
      if (preserveCooldown) {
        const legacy = legacyRefusalSchema.safeParse(body);
        if (
          legacy.success &&
          response.status === (legacy.data.error === AUTH_LEASE_OWNER_NOT_RUNNING ? 400 : 409)
        )
          throw new AuthorizationCooldownError(message, "codex");
      }
      throw new AuthorizationError(message);
    }
    const parsed = registrationSchema.safeParse(body);
    if (!parsed.success || parsed.data.sessionId !== leaseId || parsed.data.provider !== "codex") {
      if (!durableCleanup) await this.releaseQuietly(leaseId);
      throw new AuthorizationError("Host authorization lease returned an invalid registration");
    }
    return { ...parsed.data, sessionId, leaseUrl: this.leaseUrl };
  }

  async revoke(sessionId: string, capturedLeaseId?: string): Promise<void> {
    const response = await this.fetchImpl(
      new URL(`/auth-leases/${this.bindingId(sessionId, capturedLeaseId)}`, this.leaseUrl),
      {
        method: "DELETE",
        ...(capturedLeaseId !== undefined ? { redirect: "error" as const } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (capturedLeaseId !== undefined) {
      if (response.redirected || response.status !== 200) {
        await response.body?.cancel();
        if (response.redirected)
          throw new Error("Host authorization lease release followed a redirect");
        throw new Error(`Host authorization lease release failed: HTTP ${response.status}`);
      }
      const body: unknown = await response.json().catch(() => undefined);
      const receipt = releaseReceiptSchema.safeParse(body);
      if (!receipt.success || receipt.data.released !== capturedLeaseId)
        throw new Error("Host authorization lease release returned an invalid receipt");
      return;
    }
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) {
      throw new Error(`Host authorization lease release failed: HTTP ${response.status}`);
    }
  }

  private bindingId(sessionId: string, capturedLeaseId: string | undefined): string {
    if (capturedLeaseId === undefined) return this.leaseIdFor(sessionId);
    if (!AUTH_LEASE_ID_PATTERN.test(capturedLeaseId))
      throw new AuthorizationError("Invalid captured authorization lease id", 400);
    return capturedLeaseId;
  }

  /** After an ambiguous POST the host may hold the lease; release it best effort. */
  private async releaseQuietly(leaseId: string): Promise<void> {
    try {
      const response = await this.fetchImpl(new URL(`/auth-leases/${leaseId}`, this.leaseUrl), {
        method: "DELETE",
        signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
      });
      await response.body?.cancel();
    } catch {
      // After this daemon's owner stops, the host revokes it on its next lease issue,
      // account removal or start; no timer.
    }
  }
}
