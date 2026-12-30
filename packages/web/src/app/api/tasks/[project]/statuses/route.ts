import { forwardTaskProject } from "@/lib/task-project-proxy";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ project: string }> }) {
  return forwardTaskProject(request, (await params).project, "statuses");
}
