import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AuthAccountSummary, AuthProvider } from "./auth-accounts.js";

/** Display metadata from the native CLI login. */
export interface HostIdentity {
  email: string;
  organizationId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown;
  } catch {
    return undefined;
  }
}

function identityOf(email: unknown, organizationId: unknown): HostIdentity | undefined {
  const address = text(email);
  if (!address) return undefined;
  const organization = text(organizationId);
  return { email: address, ...(organization ? { organizationId: organization } : {}) };
}

async function readClaudeIdentity(
  homeDir: string,
  configDir?: string,
): Promise<HostIdentity | undefined> {
  const standardDir = join(homeDir, ".claude");
  const path =
    !configDir || configDir === standardDir
      ? join(homeDir, ".claude.json")
      : join(configDir, ".claude.json");
  const json = await readJson(path);
  const account = isRecord(json) ? json["oauthAccount"] : undefined;
  return isRecord(account)
    ? identityOf(account["emailAddress"], account["organizationUuid"])
    : undefined;
}

async function readCodexIdentity(homeDir: string): Promise<HostIdentity | undefined> {
  const json = await readJson(join(homeDir, ".codex", "auth.json"));
  const tokens = isRecord(json) ? json["tokens"] : undefined;
  const payload = isRecord(tokens) ? text(tokens["id_token"])?.split(".")[1] : undefined;
  if (!payload) return undefined;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(claims)) return undefined;
  const auth = claims["https://api.openai.com/auth"];
  return identityOf(
    claims["email"],
    (isRecord(auth) ? auth["chatgpt_account_id"] : undefined) ??
      claims["chatgpt_account_id"] ??
      (isRecord(tokens) ? tokens["account_id"] : undefined),
  );
}

/** Prefer a selectable OAuth profile of the same provider, email and known organization. */
export async function distinctHostIdentity(
  provider: AuthProvider,
  homeDir: string,
  managed: readonly Pick<
    AuthAccountSummary,
    "provider" | "identity" | "authenticated" | "credential"
  >[],
  claudeConfigDir?: string,
): Promise<HostIdentity | undefined> {
  const host =
    provider === "claude"
      ? await readClaudeIdentity(homeDir, claudeConfigDir)
      : await readCodexIdentity(homeDir);
  if (!host) return undefined;
  const email = host.email.toLowerCase();
  const duplicate = managed.some((account) => {
    const identity = account.identity;
    if (
      !account.authenticated ||
      account.provider !== provider ||
      account.credential === "api_key" ||
      identity?.keyHint !== undefined ||
      identity?.email?.trim().toLowerCase() !== email
    ) {
      return false;
    }
    const organization = text(identity.organizationId);
    return !host.organizationId || !organization || host.organizationId === organization;
  });
  return duplicate ? undefined : host;
}
