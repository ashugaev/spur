"use client";

import { SessionRow, type SessionRowAction } from "@/components/SessionRow";
import { Zone } from "@/components/Zone";
import {
  ATTENTION_LANE_META,
  type AttentionLevel,
  type DashboardSession,
  type DeskCollapsedRow,
} from "@/lib/types";

interface AttentionZoneProps {
  level: AttentionLevel;
  projectFilterId?: string;
  rows: DeskCollapsedRow[];
  collapsed?: boolean;
  onToggle?: (level: AttentionLevel) => void;
  onOpenTerminal?: (session: DashboardSession) => void;
  // The row only awaits completion; the dashboard's handler returns whether the
  // session actually completed, which only its own dialogs consume.
  onCompleteSession: (session: DashboardSession) => Promise<unknown>;
  onRestoreSession: (session: DashboardSession) => Promise<void>;
  onSessionAction: (session: DashboardSession, action: SessionRowAction) => Promise<unknown>;
  onOpenRequest?: (session: DashboardSession) => void;
}

export function AttentionZone({
  level,
  projectFilterId,
  rows,
  collapsed,
  onToggle,
  onOpenTerminal,
  onCompleteSession,
  onRestoreSession,
  onSessionAction,
  onOpenRequest,
}: AttentionZoneProps) {
  const config = ATTENTION_LANE_META[level];

  const sessionRows = rows.map((entry) => (
    <SessionRow
      key={entry.session.id}
      deskMemberCount={entry.deskMemberCount}
      projectFilterId={projectFilterId}
      session={entry.session}
      onOpenTerminal={onOpenTerminal}
      onCompleteSession={onCompleteSession}
      onRestoreSession={onRestoreSession}
      onSessionAction={onSessionAction}
      onOpenRequest={onOpenRequest}
    />
  ));

  return (
    <Zone
      label={config.label}
      tone={config.tone}
      count={rows.length}
      collapsed={collapsed}
      onToggle={onToggle ? () => onToggle(level) : undefined}
    >
      {sessionRows}
    </Zone>
  );
}
