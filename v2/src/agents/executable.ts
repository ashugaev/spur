import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, normalize, sep } from "node:path";
import type { AgentName } from "../types.js";

interface AgentExecutableSpec {
  command: string;
  env: string;
  processAliases?: readonly string[];
}

const AGENT_EXECUTABLES: Record<AgentName, AgentExecutableSpec> = {
  claude: { command: "claude", env: "SPUR_CLAUDE_BIN" },
  codex: { command: "codex", env: "SPUR_CODEX_BIN" },
  cursor: { command: "agent", env: "SPUR_CURSOR_BIN", processAliases: ["cursor-agent"] },
  opencode: { command: "opencode", env: "SPUR_OPENCODE_BIN" },
};

export interface AgentExecutableResolution {
  command: string;
  path: string | null;
  source: "environment" | "path";
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function* executablePathCandidates(command: string, path: string): Iterable<string | null> {
  for (const directory of path.split(delimiter)) {
    yield directory ? `${directory}${sep}${command}` : null;
  }
}

export function findExecutableOnPath(command: string): string | null {
  for (const candidate of executablePathCandidates(command, process.env["PATH"] ?? "")) {
    if (!candidate) continue;
    const path = normalize(candidate);
    if (isExecutable(path)) return path;
  }
  return null;
}

export function agentExecutableCommand(agent: AgentName): string {
  const executable = AGENT_EXECUTABLES[agent];
  return process.env[executable.env] || executable.command;
}

export function agentPaneChildFallbackEnabled(agent: AgentName): boolean {
  const env = `SPUR_${agent.toUpperCase()}_PANE_CHILD_FALLBACK`;
  const value = process.env[env];
  if (value === undefined || value === "auto") return true;
  if (value === "off") return false;
  throw new Error(`Invalid ${env}: expected auto or off`);
}

// The canonical binary name(s) an agent's own process is known to run as,
// independent of any SPUR_*_BIN override — the fixed point defaultProcessMatchers
// appends to the launchCommand-derived basename so an exec'ing wrapper does not
// erase the agent from ps.
export function agentProcessNames(agent: AgentName): string[] {
  const executable = AGENT_EXECUTABLES[agent];
  return [executable.command, ...(executable.processAliases ?? [])];
}

export function resolveAgentExecutable(agent: AgentName): AgentExecutableResolution {
  const executable = AGENT_EXECUTABLES[agent];
  const override = process.env[executable.env];
  const command = override || executable.command;
  if (isAbsolute(command)) {
    return {
      command,
      path: isExecutable(command) ? command : null,
      source: override ? "environment" : "path",
    };
  }
  return {
    command,
    path: findExecutableOnPath(command),
    source: override ? "environment" : "path",
  };
}

export function missingAgentExecutableMessage(agent: AgentName): string {
  const resolution = resolveAgentExecutable(agent);
  const env = AGENT_EXECUTABLES[agent].env;
  return `${agent} executable not found: ${resolution.command}; install it on PATH or set ${env} to an executable path`;
}
