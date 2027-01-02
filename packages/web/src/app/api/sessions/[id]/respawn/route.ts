import { NextResponse } from "next/server";
import { spurJsonInit, spurRequestJson } from "@/lib/spur-daemon";
import { quotaBlockedResponse, spurErrorResponse } from "@/lib/spur-error-response";
import { AGENT_OPTIONS, type AgentName } from "@/lib/agents";
import type { SpurSessionView } from "@/lib/types";

interface RouteContext {
  params: Promise<{ id: string }>;
}

interface RespawnBody {
  prompt?: string;
  attachments?: Array<{ name: string; data: string }>;
  startupAttachmentIds?: string[];
  terminateSessionId?: string;
  forceKillSource?: boolean;
  agent?: AgentName;
  model?: string;
  reasoningEffort?: string | null;
  forceQuota?: boolean;
  authAccountId?: string | null;
  useHostAuth?: true;
}

export async function POST(request: Request, context: RouteContext) {
  const { id } = await context.params;
  try {
    const body = (await request.json().catch(() => ({}))) as RespawnBody;
    const payload: Record<string, unknown> = {};
    if (body.reasoningEffort !== undefined) payload.reasoningEffort = body.reasoningEffort;
    if (body.authAccountId !== undefined) payload.authAccountId = body.authAccountId;
    if (body.useHostAuth !== undefined) payload.useHostAuth = body.useHostAuth;
    if (typeof body.prompt === "string") payload.prompt = body.prompt;
    if (Array.isArray(body.attachments) && body.attachments.length > 0) {
      payload.attachments = body.attachments;
    }
    if (Array.isArray(body.startupAttachmentIds)) {
      payload.startupAttachmentIds = body.startupAttachmentIds;
    }
    if (typeof body.forceKillSource === "boolean" && body.forceKillSource) {
      payload.forceKillSource = true;
    }
    if (body.forceQuota === true) payload.forceQuota = true;
    if (typeof body.terminateSessionId === "string" && body.terminateSessionId.trim().length > 0) {
      payload.terminateSessionId = body.terminateSessionId.trim();
    }
    if (
      typeof body.agent === "string" &&
      (AGENT_OPTIONS as readonly string[]).includes(body.agent)
    ) {
      payload.agent = body.agent;
    }
    if (typeof body.model === "string" && body.model.trim().length > 0) {
      payload.model = body.model.trim();
    }
    const result = await spurRequestJson<SpurSessionView>(
      `/sessions/${encodeURIComponent(id)}/respawn`,
      spurJsonInit("POST", Object.keys(payload).length > 0 ? payload : undefined),
    );
    return NextResponse.json(result);
  } catch (error) {
    return (
      quotaBlockedResponse(error) ?? spurErrorResponse(error, "Failed to respawn Spur session")
    );
  }
}
