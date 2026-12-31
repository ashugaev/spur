import { NextResponse } from "next/server";
import { SpurDaemonError, spurRequest, spurRequestJson } from "@/lib/spur-daemon";
import { readResponsePayload, responseErrorMessage } from "@/lib/json-payload";
import { readLifecycleSnapshot } from "@/lib/session-lifecycle";
import { spurErrorResponse } from "@/lib/spur-error-response";
import type {
  AvailableBacklogItem,
  ProjectInfo,
  SpurSessionView,
  SpurSessionsResponse,
} from "@/lib/types";

export async function GET(request: Request) {
  try {
    if (request.headers.get("x-spur-session-summary") === "1") {
      const params = new URL(request.url).searchParams;
      params.set("view", "summary");
      if (!params.has("limit")) params.set("limit", "100");
      const response = await spurRequest(`/sessions?${params}`, { signal: request.signal });
      const payload = await readResponsePayload(response);
      if (!response.ok) {
        throw new SpurDaemonError(
          responseErrorMessage(payload, "Failed to list Spur sessions"),
          response.status,
          payload,
        );
      }
      const lifecycleInstanceId = response.headers.get("x-spur-lifecycle-instance-id");
      if (
        !lifecycleInstanceId ||
        typeof payload !== "object" ||
        payload === null ||
        !("sessions" in payload) ||
        !validRows(payload.sessions, lifecycleInstanceId) ||
        !("nextCursor" in payload) ||
        (typeof payload.nextCursor !== "string" && payload.nextCursor !== null)
      )
        throw new Error("Invalid session summary page");
      const historyRevision = "historyRevision" in payload ? payload.historyRevision : undefined;
      if (historyRevision !== undefined && typeof historyRevision !== "string")
        throw new Error("Invalid session history revision");
      return NextResponse.json(
        {
          lifecycleInstanceId,
          sessions: payload.sessions,
          nextCursor: payload.nextCursor,
          ...(historyRevision !== undefined && { historyRevision }),
          daemonAlive: true,
        } satisfies SpurSessionsResponse,
        { headers: sessionHeaders },
      );
    }
    const [response, projects, backlog] = await Promise.all([
      spurRequest("/sessions?includeCompleted=1&view=dashboard"),
      spurRequestJson<ProjectInfo[]>("/projects"),
      spurRequestJson<AvailableBacklogItem[]>("/backlog/available"),
    ]);
    const payload = await readResponsePayload(response);
    if (!response.ok)
      throw new SpurDaemonError(
        responseErrorMessage(payload, "Failed to list Spur sessions"),
        response.status,
        payload,
      );
    const lifecycleInstanceId = response.headers.get("x-spur-lifecycle-instance-id");
    if (!lifecycleInstanceId?.trim() || !validRows(payload, lifecycleInstanceId)) {
      throw new Error("Invalid session lifecycle identity");
    }
    return NextResponse.json(
      {
        lifecycleInstanceId,
        sessions: payload,
        projects,
        backlog,
        daemonAlive: true,
      } satisfies SpurSessionsResponse,
      { headers: sessionHeaders },
    );
  } catch (error) {
    const response = spurErrorResponse(error, "Failed to list Spur sessions");
    for (const [name, value] of Object.entries(sessionHeaders)) response.headers.set(name, value);
    return response;
  }
}

const sessionHeaders = { "cache-control": "no-store", vary: "X-Spur-Session-Summary" };

function validRows(value: unknown, instanceId: string): value is SpurSessionView[] {
  return (
    Array.isArray(value) &&
    value.every(
      (row: unknown) =>
        typeof row === "object" &&
        row !== null &&
        "lifecycle" in row &&
        readLifecycleSnapshot(row.lifecycle)?.instanceId === instanceId,
    )
  );
}
