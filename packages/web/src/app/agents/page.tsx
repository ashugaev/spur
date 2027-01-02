import { AgentDefinitions } from "@/components/AgentDefinitions";

export const dynamic = "force-dynamic";

export default async function Agents({
  searchParams,
}: {
  searchParams: Promise<{ project?: string | string[] }>;
}) {
  const { project } = await searchParams;
  return <AgentDefinitions projectId={typeof project === "string" ? project : undefined} />;
}
