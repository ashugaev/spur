import { NextResponse, type NextRequest } from "next/server";
import { readResponsePayload } from "@/lib/json-payload";
import { spurJsonInit, spurRequest } from "@/lib/spur-daemon";

interface RouteContext {
  params: Promise<{ id: string }>;
}

interface SendBody {
  message?: string;
  attachments?: Array<{ name: string; data: string }>;
  queue?: boolean;
  interrupt?: boolean;
  forceQuota?: boolean;
  wakeIfStopped?: boolean;
}

export async function POST(request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  try {
    const body = (await request.json()) as SendBody;
    if (body.wakeIfStopped !== undefined && typeof body.wakeIfStopped !== "boolean") {
      return NextResponse.json({ error: "wakeIfStopped must be a boolean" }, { status: 400 });
    }
    const message = body.message?.trim() ?? "";
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!message && !hasAttachments) {
      return NextResponse.json({ error: "message or attachments required" }, { status: 400 });
    }
    const response = await spurRequest(
      `/sessions/${encodeURIComponent(id)}/send`,
      spurJsonInit("POST", {
        message,
        attachments: body.attachments,
        ...(body.queue !== undefined ? { queue: body.queue } : {}),
        ...(body.interrupt !== undefined ? { interrupt: body.interrupt } : {}),
        ...(body.forceQuota === true ? { forceQuota: true } : {}),
        ...(body.wakeIfStopped === true ? { wakeIfStopped: true } : {}),
      }),
    );
    return NextResponse.json(await readResponsePayload(response), { status: response.status });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Failed to send message to Spur session";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
