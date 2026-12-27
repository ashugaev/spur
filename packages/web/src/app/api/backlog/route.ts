import { NextResponse } from "next/server";
import { spurRequestJson } from "@/lib/spur-daemon";
import { spurErrorResponse } from "@/lib/spur-error-response";
import type { AvailableBacklogItem } from "@/lib/types";

export async function GET(request: Request) {
  try {
    const project = new URL(request.url).searchParams.get("project");
    const path = project
      ? `/backlog/available?${new URLSearchParams({ project })}`
      : "/backlog/available";
    const items = await spurRequestJson<AvailableBacklogItem[]>(path, {
      signal: request.signal,
    });
    return NextResponse.json(items);
  } catch (error) {
    return spurErrorResponse(error, "Failed to load Spur backlog");
  }
}
