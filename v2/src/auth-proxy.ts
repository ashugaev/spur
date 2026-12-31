import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  AuthorizationCooldownError,
  AuthorizationError,
  authProviderSchema,
  type AuthAccountsState,
} from "./auth-accounts.js";
import type { UsageEntry } from "./auth-quota.js";

const PREFLIGHT_AUTH_ID_PREFIX = "preflight_";

export function newPreflightAuthorizationId(): string {
  return `${PREFLIGHT_AUTH_ID_PREFIX}${randomUUID().replaceAll("-", "")}`;
}

const statusSchema = z.enum(["ready", "sign-in-required", "pending", "failed"]);
const loginStatusSchema = z.enum(["ready", "sign-in-required", "pending", "failed", "busy"]);
export const authLoginMethodSchema = z.enum(["oauth", "device", "browser"]);
export type AuthLoginMethod = z.infer<typeof authLoginMethodSchema>;
export const endpointSchema = z
  .string()
  .url()
  .refine((value) => {
    try {
      const endpoint = new URL(value);
      return (
        endpoint.protocol === "http:" &&
        endpoint.hostname === "127.0.0.1" &&
        endpoint.port !== "" &&
        endpoint.pathname === "/" &&
        !endpoint.username &&
        !endpoint.password &&
        !endpoint.search &&
        !endpoint.hash
      );
    } catch {
      return false;
    }
  }, "Authorization proxy endpoint must be loopback HTTP");
export const authSessionSchema = z.object({
  sessionId: z.string(),
  provider: authProviderSchema,
  mode: z.enum(["auto", "pinned"]),
  accountId: z.string().nullable(),
  effectiveAccountId: z.string(),
  generation: z.number().int().nonnegative(),
  // Lending daemon that issued the binding; absent for this daemon's own proxy.
  leaseUrl: endpointSchema.optional(),
});
export const registrationSchema = authSessionSchema.extend({
  endpoint: endpointSchema,
  token: z.string().min(1),
});
const loginSchema = z.object({
  accountId: z.string(),
  status: loginStatusSchema,
  method: z.enum(["oauth", "device", "browser", "api_key", "import"]).optional(),
  stage: z.enum(["authorize", "submitted", "verifying"]).optional(),
  errorCode: z
    .enum([
      "input_rejected",
      "expired",
      "key_rejected",
      "code_rejected",
      "provider_blocked",
      "not_confirmed",
      "identity",
      "duplicate",
      "failed",
    ])
    .optional(),
  url: z.string().optional(),
  userCode: z.string().optional(),
  prompt: z.string().optional(),
  error: z.string().optional(),
});
const stateSchema = z.object({
  accounts: z.array(
    z.object({
      id: z.string(),
      provider: authProviderSchema,
      status: statusSchema,
      error: z.string().optional(),
      cooldownUntil: z.string().datetime().optional(),
      cooldownSince: z.string().datetime().optional(),
      credential: z.enum(["oauth", "api_key"]).optional(),
      brokenAt: z.string().datetime().optional(),
      identity: z
        .object({
          email: z.string().optional(),
          organizationName: z.string().optional(),
          organizationId: z.string().optional(),
          plan: z.string().optional(),
          keyHint: z.string().optional(),
        })
        .optional(),
    }),
  ),
  sessions: z.array(authSessionSchema),
});
const usageSchema = z.object({
  usage: z.array(
    z.object({
      accountId: z.string(),
      status: z.enum(["ok", "error"]),
      httpStatus: z.number().int().optional(),
      retryAfterSeconds: z.number().int().optional(),
      body: z.string().max(65536).optional(),
    }),
  ),
});
const rotationSchema = z.object({
  event: z.literal("rotated"),
  sessionId: z.string(),
  provider: authProviderSchema,
  fromAccountId: z.string(),
  toAccountId: z.string(),
  generation: z.number().int().nonnegative(),
});
const clearCooldownSchema = z.object({ cleared: z.boolean(), active: z.boolean() });
const cooldownBlockedSchema = z.object({
  event: z.literal("cooldownBlocked"),
  accountId: z.string(),
});
const messageSchema = z.union([
  z.object({ event: z.literal("ready"), endpoint: endpointSchema }),
  rotationSchema,
  cooldownBlockedSchema,
  z.object({ id: z.number(), ok: z.literal(true), result: z.unknown() }),
  z.object({
    id: z.number(),
    ok: z.literal(false),
    error: z.object({ code: z.string(), message: z.string() }),
  }),
]);

export type AuthSession = z.infer<typeof authSessionSchema>;
export type AuthRegistration = z.infer<typeof registrationSchema>;
export type AuthLogin = z.infer<typeof loginSchema>;
export type AuthProxyState = z.infer<typeof stateSchema>;
export type AuthRotation = Omit<z.infer<typeof rotationSchema>, "event">;

export class PrivateAuthorizationNotSubmittedError extends Error {
  override readonly name = "PrivateAuthorizationNotSubmittedError";
}

type AuthControlRequest =
  | {
      method: "configure";
      params: {
        accounts: { id: string; provider: "claude" | "codex"; createdAt: string }[];
        pools: {
          provider: "claude" | "codex";
          defaultAccountId: string | null;
          defaultGeneration: number;
          autoRotate: boolean;
        }[];
        policy: { cooldownMinutes: number; maxRotationsPerEpisode: number };
      };
    }
  | { method: "getState"; params: object }
  | { method: "getUsage"; params: { accountIds: string[] } }
  | {
      method: "registerSession";
      params: {
        sessionId: string;
        provider: "claude" | "codex";
        accountId: string | null;
        quotaPreference?: { exhaustedDefaultId: string; eligibleAccountIds: string[] };
        force?: true;
      };
    }
  | { method: "clearCooldown"; params: { accountId: string; observedAt: string | null } }
  | { method: "switchSession"; params: { sessionId: string; accountId: string | null } }
  | { method: "revokeSession"; params: { sessionId: string } }
  | {
      method: "login";
      params: { accountId: string; provider: "claude" | "codex"; method: AuthLoginMethod };
    }
  | {
      method: "setApiKey";
      params: { accountId: string; provider: "claude" | "codex"; apiKey: string };
    }
  | { method: "importNativeLogin"; params: { accountId: string; provider: "claude" | "codex" } }
  | { method: "loginInput"; params: { accountId: string; input: string } }
  | { method: "loginStatus" | "cancelLogin" | "removeAccount"; params: { accountId: string } };

type RegisterSessionParams = Omit<
  Extract<AuthControlRequest, { method: "registerSession" }>["params"],
  "force"
>;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function authProxyBinaryPath(): string {
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  if (process.platform !== "linux" || !["amd64", "arm64"].includes(architecture)) {
    throw new Error("Managed authorization requires Linux amd64 or arm64");
  }
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "bin",
    "auth-proxy",
    `linux-${architecture}`,
  );
}

/** Private control channel. The companion owns durable routing and provider secrets. */
export class AuthProxy {
  private child: ChildProcessWithoutNullStreams | undefined;
  private starting: Promise<void> | undefined;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly privateRegistrationChildren = new Map<string, ChildProcessWithoutNullStreams>();
  private nextId = 0;
  private disposed = false;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryAttempts = 0;

  constructor(
    private readonly dataDir: string,
    private readonly configuration: () => {
      state: AuthAccountsState;
      policy: { cooldownMinutes: number; maxRotationsPerEpisode: number };
    },
    private readonly binaryPath: () => string,
    private readonly onRotated: (rotation: AuthRotation) => void,
    private readonly onCooldownBlocked: (accountId: string) => void,
  ) {}

  async recover(): Promise<void> {
    if (!existsSync(join(this.dataDir, "auth-proxy-state.json"))) return;
    await this.configure();
    // A daemon restart ends all preview calls. Native sessions retain their bindings.
    for (const { sessionId, provider } of (await this.getState()).sessions) {
      if (
        provider === "claude" &&
        sessionId.startsWith(PREFLIGHT_AUTH_ID_PREFIX) &&
        /^[a-f0-9]{32}$/.test(sessionId.slice(PREFLIGHT_AUTH_ID_PREFIX.length))
      ) {
        await this.revokeSession(sessionId);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.child?.stdin.end();
    this.privateRegistrationChildren.clear();
    this.rejectPending(new Error("Managed authorization proxy stopped"));
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private ensureStarted(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Managed authorization proxy stopped"));
    if (this.starting) return this.starting;
    const startup = this.start();
    this.starting = startup;
    void startup.catch(() => {
      if (this.starting === startup) this.starting = undefined;
    });
    return startup;
  }

  private start(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let ready = false;
      const child = spawn(this.binaryPath(), ["--data-dir", this.dataDir], { stdio: "pipe" });
      this.privateRegistrationChildren.clear();
      this.child = child;
      const timeout = setTimeout(() => {
        reject(new Error("Managed authorization proxy did not become ready"));
        child.kill();
      }, 30_000);
      const lines = createInterface({ input: child.stdout });
      child.stderr.resume();
      child.once("error", () => {
        clearTimeout(timeout);
        reject(new Error("Managed authorization proxy unavailable; rebuild or reinstall Spur"));
      });
      child.stdin.on("error", () => {
        if (this.child !== child) return;
        this.rejectPending(new Error("Managed authorization proxy disconnected"));
        child.kill();
      });
      lines.on("line", (line) => {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          child.kill();
          reject(new Error("Invalid authorization proxy response"));
          return;
        }
        const parsed = messageSchema.safeParse(value);
        if (!parsed.success) {
          child.kill();
          reject(new Error("Invalid authorization proxy response"));
          return;
        }
        const message = parsed.data;
        if ("event" in message && message.event === "rotated") {
          const { event: _event, ...rotation } = message;
          this.onRotated(rotation);
          return;
        }
        if ("event" in message && message.event === "cooldownBlocked") {
          this.onCooldownBlocked(message.accountId);
          return;
        }
        if ("event" in message) {
          ready = true;
          clearTimeout(timeout);
          resolve();
          return;
        }
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.result);
        else if (message.error.code === "account_cooldown")
          pending.reject(new AuthorizationCooldownError(message.error.message));
        else pending.reject(new AuthorizationError(message.error.message));
      });
      child.once("close", () => {
        clearTimeout(timeout);
        lines.close();
        if (!ready) {
          reject(new Error("Managed authorization proxy failed to start"));
        }
        if (this.child !== child) return;
        this.child = undefined;
        this.starting = undefined;
        this.privateRegistrationChildren.clear();
        this.rejectPending(new Error("Managed authorization proxy disconnected"));
        if (!this.disposed && this.recoveryAttempts < 3) {
          this.recoveryAttempts += 1;
          this.recoveryTimer = setTimeout(() => {
            this.recoveryTimer = undefined;
            void this.configure().catch(() => {});
          }, 250);
          this.recoveryTimer.unref();
        }
      });
    });
  }

  private async request(
    request: AuthControlRequest,
    onSubmit?: (child: ChildProcessWithoutNullStreams) => void,
  ): Promise<unknown> {
    await this.ensureStarted();
    return this.requestOnChild(this.child, request, onSubmit);
  }

  private requestOnChild(
    child: ChildProcessWithoutNullStreams | undefined,
    request: AuthControlRequest,
    onSubmit?: (child: ChildProcessWithoutNullStreams) => void,
  ): Promise<unknown> {
    if (this.disposed || !child || child !== this.child || child.stdin.destroyed)
      throw new Error("Managed authorization proxy unavailable");
    const id = ++this.nextId;
    const line = `${JSON.stringify({ id, ...request })}\n`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Managed authorization proxy request timed out"));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      onSubmit?.(child);
      child.stdin.write(line, (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(new Error("Managed authorization proxy disconnected"));
      });
    });
  }

  async configure(): Promise<void> {
    const { state, policy } = this.configuration();
    await this.request({
      method: "configure",
      params: {
        accounts: state.accounts.map(({ id, provider, createdAt }) => ({
          id,
          provider,
          createdAt,
        })),
        pools: (["claude", "codex"] as const).flatMap((provider) => {
          const pool = state.pools[provider];
          return pool ? [{ provider, ...pool }] : [];
        }),
        policy,
      },
    });
  }

  private async execute<T>(
    request: AuthControlRequest,
    schema: z.ZodType<T>,
    onSubmit?: (child: ChildProcessWithoutNullStreams) => void,
  ): Promise<T> {
    await this.configure();
    const value = schema.parse(await this.request(request, onSubmit));
    this.recoveryAttempts = 0;
    return value;
  }

  getState(): Promise<AuthProxyState> {
    return this.execute({ method: "getState", params: {} }, stateSchema);
  }

  /** Reads provider usage for 1 to 4 OAuth accounts; the companion allows one read at a time. */
  async getUsage(accountIds: string[]): Promise<UsageEntry[]> {
    const { usage } = await this.execute(
      { method: "getUsage", params: { accountIds } },
      usageSchema,
    );
    return usage;
  }

  /** Force binds the selected account past quota validation. */
  registerSession(params: RegisterSessionParams, force = false): Promise<AuthRegistration> {
    return this.register(params, force);
  }

  async registerPrivateSession(
    params: RegisterSessionParams,
    force = false,
  ): Promise<AuthRegistration> {
    const submission = { attempted: false };
    try {
      return await this.register(params, force, (child) => {
        submission.attempted = true;
        this.privateRegistrationChildren.set(params.sessionId, child);
      });
    } catch (cause) {
      if (submission.attempted) throw cause;
      throw new PrivateAuthorizationNotSubmittedError(
        cause instanceof Error ? cause.message : String(cause),
        { cause },
      );
    }
  }

  private register(
    params: RegisterSessionParams,
    force: boolean,
    onSubmit?: (child: ChildProcessWithoutNullStreams) => void,
  ): Promise<AuthRegistration> {
    return this.execute(
      { method: "registerSession", params: force ? { ...params, force: true } : params },
      registrationSchema,
      onSubmit,
    );
  }

  /** A state response on the original stdin stream follows the earlier register command. */
  async readPrivateSessionRegistration(sessionId: string): Promise<AuthSession | null | undefined> {
    const child = this.privateRegistrationChildren.get(sessionId);
    if (!child || child !== this.child) return undefined;
    try {
      const state = stateSchema.parse(
        await this.requestOnChild(child, { method: "getState", params: {} }),
      );
      if (this.child !== child || this.privateRegistrationChildren.get(sessionId) !== child)
        return undefined;
      return state.sessions.find((binding) => binding.sessionId === sessionId) ?? null;
    } catch {
      return undefined;
    }
  }

  forgetPrivateSessionRegistration(sessionId: string): void {
    this.privateRegistrationChildren.delete(sessionId);
  }

  /** observedAt is the start of a usage read that showed headroom; null clears unconditionally. */
  clearCooldown(
    accountId: string,
    observedAt: string | null,
  ): Promise<z.infer<typeof clearCooldownSchema>> {
    return this.execute(
      { method: "clearCooldown", params: { accountId, observedAt } },
      clearCooldownSchema,
    );
  }

  switchSession(sessionId: string, accountId: string | null): Promise<AuthRegistration> {
    return this.execute(
      { method: "switchSession", params: { sessionId, accountId } },
      registrationSchema,
    );
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.execute({ method: "revokeSession", params: { sessionId } }, z.object({}));
  }

  login(
    accountId: string,
    provider: "claude" | "codex",
    method: AuthLoginMethod,
  ): Promise<AuthLogin> {
    return this.execute({ method: "login", params: { accountId, provider, method } }, loginSchema);
  }

  setApiKey(accountId: string, provider: "claude" | "codex", apiKey: string): Promise<AuthLogin> {
    return this.execute(
      { method: "setApiKey", params: { accountId, provider, apiKey } },
      loginSchema,
    );
  }

  importNativeLogin(accountId: string, provider: "claude" | "codex"): Promise<AuthLogin> {
    return this.execute(
      { method: "importNativeLogin", params: { accountId, provider } },
      loginSchema,
    );
  }

  loginInput(accountId: string, input: string): Promise<AuthLogin> {
    return this.execute({ method: "loginInput", params: { accountId, input } }, loginSchema);
  }

  loginStatus(accountId: string): Promise<AuthLogin> {
    return this.execute({ method: "loginStatus", params: { accountId } }, loginSchema);
  }

  cancelLogin(accountId: string): Promise<AuthLogin> {
    return this.execute({ method: "cancelLogin", params: { accountId } }, loginSchema);
  }

  async removeAccount(accountId: string): Promise<void> {
    await this.execute({ method: "removeAccount", params: { accountId } }, z.object({}));
  }
}
