export interface JiraIssue {
  id: string;
  key: string;
  title: string;
  url: string;
}

export interface FetchJiraIssuesOptions {
  baseUrl: string;
  email: string;
  token: string;
  jql: string;
  maxResults: number;
  intakeSignal?: AbortSignal;
}

export const JIRA_SEARCH_MAX_RESULTS = 100;
// The default poll interval (config.ts's jira backlog intervalMs) is 60s, so
// this only needs to comfortably beat the poll cadence, not be tight — a
// maxResults=100 search can legitimately take longer than 5s on a loaded
// instance, which previously failed every poll and left the backlog stale.
const FETCH_TIMEOUT_MS = 30_000;

async function requestBody(
  url: URL,
  email: string,
  token: string,
  intakeSignal?: AbortSignal,
): Promise<{ status: number; body: string }> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${email}:${token}`, "utf8").toString("base64")}`,
      Accept: "application/json",
    },
    signal: intakeSignal ? AbortSignal.any([timeout, intakeSignal]) : timeout,
  });
  return { status: response.status, body: await response.text() };
}

export function jiraSiteIdentity(value: string): string | null {
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    /[?#]/.test(url.href)
  )
    return null;
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function issueTitle(fields: unknown): string | null {
  if (!isRecord(fields)) return null;
  const summary = fields["summary"];
  return typeof summary === "string" && summary.trim() ? summary.trim() : null;
}

function narrowIssue(value: unknown, baseUrl: string, intake: boolean): JiraIssue | null {
  if (!isRecord(value)) return null;
  const id = value["id"];
  const key = value["key"];
  const title = issueTitle(value["fields"]);
  if (typeof id !== "string" || typeof key !== "string" || title === null) {
    return null;
  }
  if (intake && (!isJiraIssueId(id) || !key.trim() || /\p{Cs}/u.test(key))) return null;
  return {
    id,
    key,
    title,
    url: `${baseUrl.replace(/\/+$/, "")}/browse/${encodeURIComponent(key)}`,
  };
}

export function isJiraIssueId(value: string): boolean {
  return /^[^\s\p{Cc}\p{Cs}]+$/u.test(value);
}

export async function fetchJiraIssues(options: FetchJiraIssuesOptions): Promise<JiraIssue[]> {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const url = new URL(`${baseUrl}/rest/api/3/search/jql`);
  url.searchParams.set("jql", options.jql);
  url.searchParams.set("fields", "summary");
  const limit = Math.min(options.maxResults, JIRA_SEARCH_MAX_RESULTS);
  url.searchParams.set("maxResults", String(limit));
  const { status, body } = await requestBody(
    url,
    options.email,
    options.token,
    options.intakeSignal,
  );
  if (status !== 200) {
    if (options.intakeSignal) throw new Error(`Jira search request failed with status ${status}`);
    throw new Error(`Jira search request failed with status ${status}: ${body.slice(0, 200)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Jira search response was not valid JSON");
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["issues"])) {
    throw new Error("Jira search response did not include issues");
  }
  const issues: unknown[] = parsed["issues"];
  const intake = options.intakeSignal !== undefined;
  return (intake ? issues.slice(0, limit) : issues)
    .map((issue) => narrowIssue(issue, baseUrl, intake))
    .filter((issue): issue is JiraIssue => issue !== null);
}
