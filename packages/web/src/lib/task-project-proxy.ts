import { NextResponse } from "next/server";
import { decodeRouteParam } from "@/lib/project-routes";
import { forwardToDaemon } from "@/lib/store-proxy-route";

export function forwardTaskProject(
  request: Request,
  projectParam: string,
  resource: "agents" | "statuses",
  agentId?: string,
): Promise<Response> | Response {
  const project = decodeRouteParam(projectParam);
  if (
    !/^[a-zA-Z0-9_:-]+$/.test(project) ||
    (agentId !== undefined && !/^[a-zA-Z0-9_-]+$/.test(agentId))
  ) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const agentPath = agentId === undefined ? "" : `/${encodeURIComponent(agentId)}`;
  return forwardToDaemon(request, `/tasks/${encodeURIComponent(project)}/${resource}${agentPath}`);
}
