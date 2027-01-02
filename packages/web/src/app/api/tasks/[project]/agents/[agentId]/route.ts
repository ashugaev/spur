import { forwardTaskProject } from "@/lib/task-project-proxy";

export const dynamic = "force-dynamic";

async function write(
  request: Request,
  { params }: { params: Promise<{ project: string; agentId: string }> },
) {
  const { project, agentId } = await params;
  return forwardTaskProject(request, project, "agents", agentId);
}

export const PUT = write;
export const DELETE = write;
