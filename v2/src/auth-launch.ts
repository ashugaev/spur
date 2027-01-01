import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureAccountProjectsLink } from "./claude-accounts.js";
import { resolveRepoPathFromWorktree } from "./workspace.js";
import type { AuthRegistration, AuthSession } from "./auth-proxy.js";

export function managedClaudeHomePath(sessionToolDir: string): string {
  return join(sessionToolDir, "managed-claude-home");
}

// Host ~/.claude user configuration shared by managed homes. Never credentials.
const HOST_CLAUDE_ENTRIES = [
  "CLAUDE.md",
  "settings.json",
  "skills",
  "agents",
  "commands",
  "plugins",
  "hooks",
  "output-styles",
] as const;

export function publicAuthSession(registration: AuthRegistration): AuthSession {
  const { endpoint: _endpoint, token: _token, ...session } = registration;
  return session;
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function lstatOrUndefined(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const CLAUDE_OAUTH_OVERRIDE_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "AWS_BEARER_TOKEN_BEDROCK",
];

// Managed sessions also strip every variable that could carry a user endpoint override.
function steersAuthorization(key: string): boolean {
  return (
    CLAUDE_OAUTH_OVERRIDE_ENV.includes(key) ||
    (key.startsWith("ANTHROPIC_") && !key.endsWith("_MODEL")) ||
    key.startsWith("CLAUDE_CODE_USE_") ||
    /^CLAUDE_CODE_SKIP_[A-Z]+_AUTH$/.test(key)
  );
}
const AUTH_SETTINGS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport"];

function steersCodexAuthorization(key: string): boolean {
  return key.startsWith("OPENAI_") || key === "CODEX_API_KEY";
}

// Blanks every inherited variable that could steer a managed session around the proxy.
function blankedInheritedEnv(steers: (key: string) => boolean): Record<string, string> {
  return Object.fromEntries(
    Object.keys(process.env)
      .filter(steers)
      .map((key) => [key, ""]),
  );
}

/** Host settings without authorization overrides, or undefined when none are present. */
function sanitizedHostSettings(path: string): Record<string, unknown> | undefined {
  const settings = readJsonObject(path);
  if (!settings) return undefined;
  const env = settings["env"];
  const envObject =
    typeof env === "object" && env !== null && !Array.isArray(env)
      ? (env as Record<string, unknown>)
      : undefined;
  const steeredEnv = Object.keys(envObject ?? {}).filter(steersAuthorization);
  const steeredKeys = AUTH_SETTINGS.filter((key) => key in settings);
  if (steeredEnv.length === 0 && steeredKeys.length === 0) return undefined;
  const sanitized = Object.fromEntries(
    Object.entries(settings).filter(([key]) => !steeredKeys.includes(key)),
  );
  if (envObject) {
    sanitized["env"] = Object.fromEntries(
      Object.entries(envObject).filter(([key]) => !steeredEnv.includes(key)),
    );
  }
  return sanitized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function claudeOAuthOverridden(
  configDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const configured = (value: unknown) => typeof value === "string" && value !== "";
  if (CLAUDE_OAUTH_OVERRIDE_ENV.some((key) => configured(env[key]))) return true;
  const settings = readJsonObject(join(configDir, "settings.json"));
  if (!settings) return false;
  const settingsEnv = settings["env"];
  return (
    AUTH_SETTINGS.some((key) => configured(settings[key])) ||
    (isRecord(settingsEnv) && CLAUDE_OAUTH_OVERRIDE_ENV.some((key) => configured(settingsEnv[key])))
  );
}

function linkHostClaudeConfig(
  claudeConfigDir: string,
  trustedCwd?: string,
  repoRoot?: string,
): void {
  const hostHome = join(homedir(), ".claude");
  for (const name of HOST_CLAUDE_ENTRIES) {
    const target = join(hostHome, name);
    const link = join(claudeConfigDir, name);
    const existing = lstatOrUndefined(link);
    const sanitized = name === "settings.json" ? sanitizedHostSettings(target) : undefined;
    if (sanitized) {
      if (existing) unlinkSync(link);
      writeFileSync(link, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
      continue;
    }
    if (existing?.isSymbolicLink() && readlinkSync(link) === target && existsSync(target)) continue;
    // Replace only links and the sanitized settings copy; never a directory the agent created.
    if (existing && (existing.isSymbolicLink() || name === "settings.json")) unlinkSync(link);
    else if (existing) continue;
    if (existsSync(target)) symlinkSync(target, link);
  }
  // User-scope MCP servers live in ~/.claude.json next to host account state; copy only them.
  const onboarding = join(claudeConfigDir, ".claude.json");
  const hostState = readJsonObject(join(homedir(), ".claude.json"));
  const hostServers = hostState?.["mcpServers"];
  const { mcpServers: _staleServers, ...managedState } = readJsonObject(onboarding) ?? {};
  // Claude keeps trust per folder in .claude.json; a managed session always trusts its own cwd.
  // Claude also checks the main repo root of a worktree; carry only trust the host already granted.
  const hostProjects = hostState?.["projects"];
  const hostRootProject =
    repoRoot !== undefined && isRecord(hostProjects) ? hostProjects[repoRoot] : undefined;
  const trustedDirs = [
    trustedCwd,
    isRecord(hostRootProject) && hostRootProject["hasTrustDialogAccepted"] === true
      ? repoRoot
      : undefined,
  ].filter((dir): dir is string => dir !== undefined);
  const projects = managedState["projects"];
  const trustedProjects =
    trustedDirs.length > 0
      ? {
          ...(isRecord(projects) ? projects : {}),
          ...Object.fromEntries(
            trustedDirs.map((dir) => [
              dir,
              {
                ...(projects as Record<string, object> | undefined)?.[dir],
                hasTrustDialogAccepted: true,
              },
            ]),
          ),
        }
      : projects;
  writeFileSync(
    onboarding,
    `${JSON.stringify({
      ...managedState,
      ...(trustedProjects !== undefined ? { projects: trustedProjects } : {}),
      hasCompletedOnboarding: true,
      ...(hostServers !== undefined ? { mcpServers: hostServers } : {}),
    })}\n`,
    { mode: 0o600 },
  );
}

/** Drops host copies (user MCP servers, sanitized settings) once a managed session is torn down. */
export function scrubManagedClaudeHome(sessionToolDir: string): void {
  const claudeConfigDir = managedClaudeHomePath(sessionToolDir);
  const onboarding = join(claudeConfigDir, ".claude.json");
  const state = readJsonObject(onboarding);
  if (state) {
    const { mcpServers: _servers, projects, ...rest } = state;
    const kept =
      typeof projects === "object" && projects !== null && !Array.isArray(projects)
        ? Object.fromEntries(
            Object.entries(projects).map(([dir, entry]) => {
              if (typeof entry !== "object" || entry === null) return [dir, entry];
              const { hasTrustDialogAccepted: _trust, ...project } = entry as Record<
                string,
                unknown
              >;
              return [dir, project];
            }),
          )
        : projects;
    if ("mcpServers" in state || projects !== undefined) {
      writeFileSync(
        onboarding,
        `${JSON.stringify({ ...rest, ...(kept !== undefined ? { projects: kept } : {}) })}\n`,
        { mode: 0o600 },
      );
    }
  }
  const settings = join(claudeConfigDir, "settings.json");
  if (lstatOrUndefined(settings)?.isFile()) unlinkSync(settings);
}

export function withoutParentManagedAuth(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inherited = { ...env };
  delete inherited.SPUR_AUTH_PROXY_TOKEN;
  if (
    env.SPUR_SESSION_TOOL_DIR &&
    env.CLAUDE_CONFIG_DIR === managedClaudeHomePath(env.SPUR_SESSION_TOOL_DIR)
  ) {
    delete inherited.CLAUDE_CONFIG_DIR;
    delete inherited.ANTHROPIC_BASE_URL;
    delete inherited.ANTHROPIC_AUTH_TOKEN;
  }
  return inherited;
}

export async function managedAuthLaunch(
  registration: AuthRegistration | undefined,
  sessionToolDir: string,
  codexArgs: readonly string[] = [],
  trustedCwd?: string,
): Promise<{
  env?: Record<string, string>;
  claudeConfigDir?: string;
  codexArgs?: string[];
}> {
  if (!registration) return {};
  if (registration.provider === "claude") {
    const claudeConfigDir = managedClaudeHomePath(sessionToolDir);
    mkdirSync(claudeConfigDir, { recursive: true });
    linkHostClaudeConfig(
      claudeConfigDir,
      trustedCwd,
      trustedCwd !== undefined ? await resolveRepoPathFromWorktree(trustedCwd) : undefined,
    );
    ensureAccountProjectsLink({ configDir: claudeConfigDir });
    return {
      claudeConfigDir,
      env: {
        ...blankedInheritedEnv(steersAuthorization),
        ANTHROPIC_BASE_URL: registration.endpoint,
        ANTHROPIC_AUTH_TOKEN: registration.token,
        ANTHROPIC_API_KEY: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
      },
    };
  }
  return {
    env: {
      ...blankedInheritedEnv(steersCodexAuthorization),
      SPUR_AUTH_PROXY_TOKEN: registration.token,
      OPENAI_API_KEY: "",
      CODEX_API_KEY: "",
    },
    codexArgs: [
      ...codexArgs,
      "-c",
      'model_provider="spur_managed"',
      "-c",
      'model_providers.spur_managed.name="Spur"',
      "-c",
      `model_providers.spur_managed.base_url=${JSON.stringify(`${registration.endpoint}/v1`)}`,
      "-c",
      'model_providers.spur_managed.env_key="SPUR_AUTH_PROXY_TOKEN"',
      "-c",
      'model_providers.spur_managed.wire_api="responses"',
      "-c",
      "model_providers.spur_managed.requires_openai_auth=false",
      "-c",
      "model_providers.spur_managed.supports_websockets=false",
    ],
  };
}
