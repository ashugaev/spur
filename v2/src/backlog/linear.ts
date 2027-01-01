import { z } from "zod";
import type { Failure, Issue, Reader } from "./reader.js";

const scopeQuery = `query Scope($team: String!, $project: ID!, $states: [ID!]!, $count: Int!) {
  organization { id }
  team(id: $team) {
    id
    projects(first: 1, includeSubTeams: false, filter: {id: {eq: $project}}) { nodes { id } }
    states(first: $count, filter: {id: {in: $states}}) { nodes { id team { id } } }
  }
}`;

const issuesQuery = `query Issues($team: ID!, $project: ID!, $states: [ID!]!, $after: String) {
  organization { id }
  issues(first: 50, after: $after, filter: {
    team: {id: {eq: $team}}, project: {id: {eq: $project}}, state: {id: {in: $states}}
  }) {
    nodes { id identifier title url team { id } project { id } state { id } }
    pageInfo { hasNextPage endCursor }
  }
}`;

const id = z.string().regex(/^\S+$/);
const ref = z.object({ id });
const scope = z.object({
  organizationId: id,
  teamId: id,
  trackerProjectId: id,
  stateIds: z.array(id).min(1),
});
const membership = z.object({
  organization: ref,
  team: ref.extend({
    projects: z.object({ nodes: z.array(ref) }),
    states: z.object({ nodes: z.array(ref.extend({ team: ref })) }),
  }),
});
const issue = ref.extend({
  identifier: id,
  title: z.string().trim().min(1),
  url: z.string().refine((value) => {
    const url = URL.parse(value);
    return (
      url?.origin === "https://linear.app" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/[^/]+\/issue\/[^/]+(?:\/[^/]*)?$/.test(url.pathname)
    );
  }),
  team: ref,
  project: ref,
  state: ref,
});
const page = z.object({
  organization: ref,
  issues: z.object({
    nodes: z.array(issue).max(50),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().regex(/\S/).nullable() }),
  }),
});
const envelope = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.unknown()).optional(),
});
const errorCode = z.object({ extensions: z.object({ code: z.string() }) });

// Honor init.signal until the response body has been fully read.
type Transport = (url: string, init: RequestInit) => Promise<Response>;

function fail(failure: Failure) {
  return { ok: false, failure } as const;
}

const cancelled = fail({ reason: "cancelled", retry: "discard" });
const invalid = fail({ reason: "schema", retry: "blocked" });
const denied = fail({ reason: "scope", retry: "blocked" });
const unauthorized = fail({ reason: "auth", retry: "blocked" });

function throttle(headers: Headers) {
  const now = Date.now();
  const after = headers.get("retry-after") ?? "";
  const delays = ["requests", "complexity", "endpoint-requests"].map((name) => {
    const prefix = "x-ratelimit-" + name;
    if (headers.get(prefix + "-remaining") !== "0") return 0;
    const value = headers.get(prefix + "-reset") ?? "";
    return /^\d+$/.test(value) ? Number(value) - now : 0;
  });
  if (/^\d+$/.test(after)) delays.push(Number(after) * 1000);
  else if (after.endsWith(" GMT")) delays.push(Date.parse(after) - now);
  const delay = Math.max(0, ...delays.filter(Number.isSafeInteger));
  return fail({
    reason: "quota",
    retry: "bucket",
    ...(delay > 0 ? { retryAfterMs: delay } : {}),
  });
}

async function releaseUnreadBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Cleanup cannot change the observed HTTP failure.
  }
}

async function request(
  transport: Transport,
  token: string,
  signal: AbortSignal,
  query: string,
  variables: object,
) {
  const deadline = AbortSignal.timeout(30_000);
  try {
    signal.throwIfAborted();
    const response = await transport("https://api.linear.app/graphql", {
      method: "POST",
      redirect: "error",
      headers: { Authorization: token, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.any([signal, deadline]),
    });
    const { status, headers } = response;
    if (status !== 200 && status !== 400) {
      void releaseUnreadBody(response);
      if (status === 429) return throttle(headers);
      signal.throwIfAborted();
      if (status === 401 || status === 403) return unauthorized;
      if (status >= 500) return fail({ reason: "unavailable", retry: "binding" });
      return invalid;
    }

    const result = envelope.safeParse(await response.json());
    const codes = result.data?.errors?.map((e) => errorCode.safeParse(e).data?.extensions.code);
    // A late throttle still belongs to the original credential bucket.
    if (codes?.includes("RATELIMITED")) return throttle(headers);
    if (signal.aborted) return cancelled;
    if (deadline.aborted) return fail({ reason: "timeout", retry: "binding" });
    if (codes?.includes("AUTHENTICATION_ERROR") || codes?.includes("FORBIDDEN")) {
      return unauthorized;
    }
    if (!result.success || status !== 200 || codes?.length) return invalid;
    return { ok: true, data: result.data.data } as const;
  } catch (error) {
    if (signal.aborted) return cancelled;
    if (deadline.aborted || (error instanceof Error && error.name === "TimeoutError")) {
      return fail({ reason: "timeout", retry: "binding" });
    }
    if (error instanceof SyntaxError) return invalid;
    return fail({ reason: "transport", retry: "binding" });
  }
}

const EXTERNAL_ID_PREFIX = "linear:v1:";

export function linearExternalId(organizationId: string, issueId: string): string {
  const tuple = JSON.stringify([organizationId, issueId]);
  return EXTERNAL_ID_PREFIX + Buffer.from(tuple).toString("base64url");
}

export function parseLinearExternalId(
  value: string,
): { organizationId: string; issueId: string } | null {
  if (!value.startsWith(EXTERNAL_ID_PREFIX)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(value.slice(EXTERNAL_ID_PREFIX.length), "base64url").toString(),
    );
  } catch {
    return null;
  }
  const tuple = z.tuple([id, id]).safeParse(parsed);
  if (!tuple.success) return null;
  const [organizationId, issueId] = tuple.data;
  return linearExternalId(organizationId, issueId) === value ? { organizationId, issueId } : null;
}

export function bindLinearReader(
  filter: z.input<typeof scope>,
  token: string,
  transport: Transport,
): Reader {
  const parsed = scope.safeParse(filter);
  let verified = false;
  return {
    async read(signal) {
      const shouldDiscard = (result?: Awaited<ReturnType<typeof request>>) =>
        signal.aborted && (!result || result.ok || result.failure.retry !== "bucket");
      if (shouldDiscard()) return cancelled;
      if (!parsed.success || !/^\S+$/.test(token)) {
        return fail({ reason: "configuration", retry: "blocked" });
      }
      const {
        organizationId,
        teamId: team,
        trackerProjectId: project,
        stateIds: states,
      } = parsed.data;
      const allowed = new Set(states);
      if (allowed.size !== states.length) {
        return fail({ reason: "configuration", retry: "blocked" });
      }
      const variables = { team, project, states };

      if (!verified) {
        const result = await request(transport, token, signal, scopeQuery, {
          ...variables,
          count: states.length,
        });
        if (shouldDiscard(result)) return cancelled;
        if (!result.ok) return result;
        const parsedScope = membership.safeParse(result.data);
        if (!parsedScope.success) return invalid;
        const { organization, team: owner } = parsedScope.data;
        const found = owner.states.nodes;
        if (
          organization.id !== organizationId ||
          owner.id !== team ||
          owner.projects.nodes.length !== 1 ||
          owner.projects.nodes[0]?.id !== project ||
          found.length !== states.length ||
          new Set(found.map((s) => s.id)).size !== states.length ||
          found.some((s) => s.team.id !== team || !allowed.has(s.id))
        ) {
          return denied;
        }
        verified = true;
      }

      const rows = new Map<string, z.output<typeof issue>>();
      let after: string | null = null;
      let truncated = false;
      for (let index = 0; index < 2; index++) {
        const result = await request(transport, token, signal, issuesQuery, {
          ...variables,
          after,
        });
        if (shouldDiscard(result)) return cancelled;
        if (!result.ok) return result;
        const parsedPage = page.safeParse(result.data);
        if (!parsedPage.success) return invalid;
        if (parsedPage.data.organization.id !== organizationId) return denied;
        const { nodes, pageInfo } = parsedPage.data.issues;
        for (const row of nodes) {
          if (row.team.id !== team || row.project.id !== project || !allowed.has(row.state.id)) {
            return denied;
          }
          const previous = rows.get(row.id);
          if (
            previous &&
            (previous.identifier !== row.identifier ||
              previous.title !== row.title ||
              previous.url !== row.url ||
              previous.state.id !== row.state.id)
          ) {
            return invalid;
          }
          rows.set(row.id, row);
        }
        truncated = pageInfo.hasNextPage;
        if (after && (!nodes.length || pageInfo.endCursor === after)) return invalid;
        if (!truncated) break;
        if (!nodes.length || !pageInfo.endCursor) return invalid;
        after = pageInfo.endCursor;
      }
      const items = Array.from(rows.values(), (row): Issue => {
        const externalId = linearExternalId(organizationId, row.id);
        return { externalId, key: row.identifier, title: row.title, url: row.url };
      });
      if (shouldDiscard()) return cancelled;
      return { ok: true, items, truncated };
    },
  };
}
