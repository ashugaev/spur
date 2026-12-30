"use client";

import { INPUT_CLASS } from "@/design/classes";
import { AGENT_OPTIONS, getAgentDisplayName, type AgentName } from "@/lib/agents";

export function AgentSelect({
  value,
  onChange,
  ariaLabel = "Agent",
  className = INPUT_CLASS,
  formatLabel = getAgentDisplayName,
}: {
  value: AgentName;
  onChange: (next: AgentName) => void;
  ariaLabel?: string;
  className?: string;
  formatLabel?: (agent: AgentName) => string;
}) {
  return (
    <select
      aria-label={ariaLabel}
      className={className}
      onChange={(event) => onChange(event.target.value as AgentName)}
      value={value}
    >
      {AGENT_OPTIONS.map((agent) => (
        <option key={agent} value={agent}>
          {formatLabel(agent)}
        </option>
      ))}
    </select>
  );
}
