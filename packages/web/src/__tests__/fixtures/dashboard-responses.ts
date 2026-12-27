export function dashboardReadResponse(
  input: string,
  fixture: {
    lifecycleInstanceId: string;
    projects: readonly unknown[];
    sessions: readonly { project: string }[];
  },
): Response | undefined {
  const { pathname, searchParams } = new URL(input, window.location.origin);
  if (pathname === "/api/projects") return Response.json(fixture.projects);
  if (pathname === "/api/backlog") return Response.json([]);
  if (pathname === "/api/sessions") {
    const project = searchParams.get("project");
    return Response.json({
      lifecycleInstanceId: fixture.lifecycleInstanceId,
      sessions: fixture.sessions.filter((row) => !project || row.project === project),
      nextCursor: null,
    });
  }
}
