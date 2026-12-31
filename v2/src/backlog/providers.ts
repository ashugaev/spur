import { fetchJiraIssues } from "../jira.js";
import type { AvailableBacklogItem, BacklogConfig, SourceConfig } from "../types.js";

type BacklogFetchItem = Pick<AvailableBacklogItem, "externalId" | "key" | "title" | "url">;

export type BacklogReader = () => Promise<{ items: readonly BacklogFetchItem[] }>;

export function bindBacklogReader(
  binding: BacklogConfig,
  connection: SourceConfig | undefined,
): BacklogReader | undefined {
  if (connection?.type !== binding.provider) return undefined;

  return async () => {
    const issues = await fetchJiraIssues({
      baseUrl: connection.baseUrl,
      email: connection.email,
      token: connection.token,
      jql: binding.query,
      maxResults: 100,
    });
    return {
      items: issues.map(({ id, key, title, url }) => ({ externalId: id, key, title, url })),
    };
  };
}
