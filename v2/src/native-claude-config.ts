import { isAbsolute, join } from "node:path";

export interface NativeClaudeConfig {
  homeDir: string;
  configDir?: string;
}

export const CLAUDE_OAUTH_OVERRIDE_ENV = [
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
] satisfies readonly string[];

export function resolveNativeClaudeConfig(
  homeDir: string,
  configDir?: string,
): NativeClaudeConfig | undefined {
  if (!configDir) return { homeDir };
  if (!isAbsolute(configDir)) return undefined;
  return configDir === join(homeDir, ".claude") ? { homeDir } : { homeDir, configDir };
}
