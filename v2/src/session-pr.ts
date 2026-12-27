import { gh } from "./gh.js";
import {
  type PrLookupPr,
  parseRepoSlugFromRemoteUrl,
  resolvePrLookupRepo,
  resolvePrLookups,
} from "./pr-lookup.js";
import type { SessionLink, SessionPrBinding, SessionRecord, SessionSlots } from "./types.js";
import { type BranchDestination, readBranchDestination, readCurrentBranch } from "./workspace.js";

const GITHUB_PR_PATH_RE = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/;
const LEGACY_PR_LABELS = new Set(["pr", "github-pr", "github_pr"]);

export interface SessionPrState {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  title: string;
  url: string;
}

function isLegacyPrLink(link: SessionLink): boolean {
  return LEGACY_PR_LABELS.has(link.label);
}

function normalizeLegacyPrLink(link: SessionLink): SessionLink {
  if (!isLegacyPrLink(link)) {
    return link;
  }
  return {
    ...link,
    label: "pr",
  };
}

function buildSessionSlots(
  slots: Pick<SessionSlots, "title" | "titleSource" | "tags"> | undefined,
  links: SessionLink[],
): SessionSlots | undefined {
  const tags = slots?.tags ?? [];
  if (!slots?.title && links.length === 0 && tags.length === 0 && !slots?.titleSource) {
    return undefined;
  }
  return {
    ...(slots?.title ? { title: slots.title } : {}),
    ...(slots?.titleSource ? { titleSource: slots.titleSource } : {}),
    links,
    ...(tags.length > 0 ? { tags } : {}),
  };
}

function normalizeSessionSlots(slots: SessionSlots | undefined): SessionSlots | undefined {
  if (!slots) {
    return undefined;
  }
  return buildSessionSlots(slots, slots.links.map(normalizeLegacyPrLink));
}

function isKnownPrState(value: unknown): value is SessionPrState["state"] {
  return value === "OPEN" || value === "CLOSED" || value === "MERGED";
}

function readSessionPrState(value: unknown, fallbackNumber: number): SessionPrState | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    !isKnownPrState(record["state"]) ||
    typeof record["title"] !== "string" ||
    typeof record["url"] !== "string"
  ) {
    return null;
  }
  const number = typeof record["number"] === "number" ? record["number"] : fallbackNumber;
  if (!Number.isInteger(number)) {
    return null;
  }
  return {
    number,
    state: record["state"],
    title: record["title"],
    url: record["url"],
  };
}

function findNativePrLink(slots: SessionSlots | undefined): SessionLink | null {
  if (!slots) {
    return null;
  }
  for (let index = slots.links.length - 1; index >= 0; index -= 1) {
    const link = slots.links[index];
    if (link && link.label === "pr" && parseSessionPrBinding(link.url) !== null) {
      return link;
    }
  }
  return null;
}

export function parseSessionPrBinding(url: string): SessionPrBinding | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const match = parsed.pathname.match(GITHUB_PR_PATH_RE);
  if (!match) {
    return null;
  }

  const number = Number.parseInt(match[3] ?? "", 10);
  if (!Number.isFinite(number)) {
    return null;
  }

  return {
    number,
    repo: `${match[1]}/${match[2]}`,
    url: parsed.toString(),
  };
}

export function toSessionPrLink(pr: SessionPrBinding): SessionLink {
  return {
    label: "pr",
    url: pr.url,
  };
}

function removeNativePrLinks(slots: SessionSlots | undefined): SessionSlots | undefined {
  if (!slots) {
    return undefined;
  }
  const links = slots.links.filter(
    (link) => link.label !== "pr" || parseSessionPrBinding(link.url) === null,
  );
  return buildSessionSlots(slots, links);
}

export function normalizeSessionPrBinding(session: SessionRecord): SessionRecord {
  const normalizedSlots = normalizeSessionSlots(session.slots);
  const nativePrLink = findNativePrLink(normalizedSlots);
  const pr =
    session.pr ??
    (nativePrLink ? (parseSessionPrBinding(nativePrLink.url) ?? undefined) : undefined);
  const slots = session.pr || pr ? removeNativePrLinks(normalizedSlots) : normalizedSlots;
  const normalized: SessionRecord = {
    ...session,
    ...(pr ? { pr } : {}),
    ...(slots ? { slots } : {}),
  };
  if (!pr) {
    delete normalized.pr;
  }
  if (!slots) {
    delete normalized.slots;
  }
  return normalized;
}

export function deriveSessionSlots(
  session: Pick<SessionRecord, "slots" | "pr">,
): SessionSlots | undefined {
  const normalizedSlots = normalizeSessionSlots(session.slots);
  const slots = session.pr ? removeNativePrLinks(normalizedSlots) : normalizedSlots;
  const links = [...(slots?.links ?? [])];
  if (session.pr) {
    links.push(toSessionPrLink(session.pr));
  }
  return buildSessionSlots(slots, links);
}

export async function resolvePrDiscoveryBranch(
  worktreePath: string,
  sessionBranch: string,
): Promise<string> {
  try {
    const currentBranch = (await readCurrentBranch(worktreePath)).trim();
    if (currentBranch && currentBranch !== "HEAD") {
      return currentBranch;
    }
  } catch {
    // Fall back to persisted metadata when the worktree branch cannot be read.
  }
  return sessionBranch;
}

/**
 * One-shot open-PR discovery for a single branch. Thin wrapper over the batched
 * resolver: one `gh api graphql` instead of one `gh pr list --head`, bypassing
 * the poll queue and the poll budget gate so interactive callers (teardown's
 * open-PR check) keep today's behavior.
 *
 * Returns null only for a definite "no open PR". A lookup that produced no
 * answer at all — rate limit, HTTP 5xx, auth, timeout — throws, because the
 * caller's fail-safe (the open-PR teardown prompt) reads null as "safe to
 * remove the branch". Collapsing the two would delete a worktree and branch out
 * from under an open PR every time GitHub was briefly unreachable.
 * Found bindings are candidates; lifecycle resolution verifies head ownership.
 */
export async function discoverSessionPrBinding(
  worktreePath: string,
  sessionBranch: string,
): Promise<SessionPrBinding | null> {
  const branch = await resolvePrDiscoveryBranch(worktreePath, sessionBranch);
  return discoverPrBindingForBranch(worktreePath, branch);
}

async function discoverPrBindingForBranch(
  worktreePath: string,
  branch: string,
): Promise<SessionPrBinding | null> {
  const slug = await resolvePrLookupRepo(worktreePath, { bypassMissMemo: true });
  if (!slug) {
    // No slug from the remotes: a GitHub Enterprise host Spur cannot recognize
    // by name, an ssh alias, or no GitHub remote at all. gh resolves the host
    // itself, so ask it per branch rather than reporting "no PR" — and let its
    // failure propagate, same as before batching.
    return discoverSessionPrBindingViaPrList(worktreePath, branch);
  }
  const [outcome] = await resolvePrLookups([{ slug, branch, worktreePath }]);
  if (!outcome || outcome.status === "skipped") {
    throw new Error(
      `PR lookup for ${slug.owner}/${slug.name}#${branch} produced no answer: ${
        outcome?.message ?? "no outcome"
      }`,
    );
  }
  if (outcome.status !== "found") {
    return null;
  }
  return prLookupBindingOf(outcome.pr);
}

/**
 * Per-branch discovery through `gh pr list`, for repos whose remote yields no
 * usable owner/name. gh resolves the host from its own config, so this covers
 * every host gh is authenticated against; a gh failure throws.
 */
async function discoverSessionPrBindingViaPrList(
  worktreePath: string,
  branch: string,
): Promise<SessionPrBinding | null> {
  const raw = await gh(
    worktreePath,
    "pr",
    "list",
    "--head",
    branch,
    "--json",
    "number,title,url",
    "--limit",
    "1",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`gh pr list returned unreadable JSON for ${branch}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`gh pr list returned an unexpected payload for ${branch}`);
  }
  const first: unknown = parsed[0];
  if (first === undefined) {
    return null;
  }
  if (
    typeof first !== "object" ||
    first === null ||
    typeof (first as { url?: unknown }).url !== "string" ||
    typeof (first as { number?: unknown }).number !== "number"
  ) {
    throw new Error(`gh pr list returned an unexpected PR entry for ${branch}`);
  }
  const entry = first as { number: number; url: string };
  const binding = parseSessionPrBinding(entry.url);
  if (!binding) {
    return null;
  }
  return { ...binding, number: entry.number };
}

/** Maps a found lookup result onto a session PR binding. Open PRs only. */
export function prLookupBindingOf(pr: PrLookupPr): SessionPrBinding | null {
  const binding = parseSessionPrBinding(pr.url);
  if (!binding) {
    return null;
  }
  return { ...binding, number: pr.number };
}

/**
 * The `--repo` argument for a session's bound PR.
 *
 * The binding carries its own repo, which can differ from the worktree's remote
 * (workspace reuse, a handoff, a stale auto-detect). Without --repo gh resolves
 * the number against the worktree remote and fails with "Could not resolve to a
 * PullRequest", which teardown reports as a permanent "PR check unavailable" 409.
 *
 * A bare `owner/repo` would drop the host and send an Enterprise binding to
 * github.com, so the host from the binding URL is carried the same way
 * `boundRepoSlug` carries it in review-providers/github.ts.
 */
function prRepoArg(pr: SessionPrBinding): string {
  let host: string;
  try {
    host = new URL(pr.url).hostname.toLowerCase();
  } catch {
    return pr.repo;
  }
  return host === "github.com" ? pr.repo : `${host}/${pr.repo}`;
}

export async function viewSessionPrState(
  worktreePath: string,
  pr: SessionPrBinding,
): Promise<SessionPrState | null> {
  const raw = await gh(
    worktreePath,
    "pr",
    "view",
    String(pr.number),
    "--repo",
    prRepoArg(pr),
    "--json",
    "number,state,title,url",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  return readSessionPrState(parsed, pr.number);
}

export async function closeSessionPr(worktreePath: string, pr: SessionPrBinding): Promise<void> {
  await gh(worktreePath, "pr", "close", String(pr.number), "--repo", prRepoArg(pr));
}

export interface OpenPullRequestSummary {
  number: number;
  headRefName: string;
}

const DEFAULT_OPEN_PR_LIST_LIMIT = 1000;

function isOpenPullRequestSummary(value: unknown): value is OpenPullRequestSummary {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record["number"] === "number" && typeof record["headRefName"] === "string";
}

// Session GC's PR probe: one batch call per repo (github-ci.ts's `gh run
// list --repo` precedent) instead of one `gh pr view` per session. Any
// failure — bad JSON, a non-array payload, a malformed item, or the result
// count saturating `limit` (meaning the true open-PR set may be larger than
// what came back) — throws, never returns a partial or "assume none" result.
// The GC invariant is "any probe error blocks", so a throw here is exactly
// the contract the caller needs.
export async function listOpenPullRequests(
  repo: string,
  limit = DEFAULT_OPEN_PR_LIST_LIMIT,
): Promise<OpenPullRequestSummary[]> {
  const raw = await gh(
    process.cwd(),
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    "number,headRefName",
    "--limit",
    String(limit),
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`gh pr list --repo ${repo} returned invalid JSON`, { cause: error });
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`gh pr list --repo ${repo} returned a non-array payload`);
  }
  const items: OpenPullRequestSummary[] = [];
  for (const entry of parsed) {
    if (!isOpenPullRequestSummary(entry)) {
      throw new Error(`gh pr list --repo ${repo} returned an item with an unexpected shape`);
    }
    items.push({ number: entry.number, headRefName: entry.headRefName });
  }
  if (items.length >= limit) {
    throw new Error(
      `gh pr list --repo ${repo} returned ${items.length} open PRs, at or above the ${limit} limit; open-PR set is unresolvable`,
    );
  }
  return items;
}

// Resolves the `owner/repo` slug for a worktree-less project path (a
// session's `pr` binding already carries its own repo slug; this is only
// needed as a fallback when no member has one yet).
export async function resolveRepoSlug(cwd: string): Promise<string> {
  const raw = await gh(cwd, "repo", "view", "--json", "nameWithOwner");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`gh repo view returned invalid JSON for ${cwd}`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`gh repo view returned a non-object payload for ${cwd}`);
  }
  const nameWithOwner = (parsed as Record<string, unknown>)["nameWithOwner"];
  if (typeof nameWithOwner !== "string" || !nameWithOwner.trim()) {
    throw new Error(`gh repo view returned an unexpected shape for ${cwd}`);
  }
  return nameWithOwner;
}

async function ownsSessionPr(
  worktreePath: string,
  pr: SessionPrBinding,
  destinations: readonly BranchDestination[],
  localBranch: string,
): Promise<boolean> {
  const raw = await gh(
    worktreePath,
    "pr",
    "view",
    String(pr.number),
    "--repo",
    prRepoArg(pr),
    "--json",
    "headRefName,headRepository,headRepositoryOwner,url",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error("gh pr view returned unreadable ownership metadata", { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("gh pr view returned invalid ownership metadata");
  }
  const record = parsed as Record<string, unknown>;
  const repository = record["headRepository"];
  const owner = record["headRepositoryOwner"];
  const headRef = record["headRefName"];
  const url = record["url"];
  const name =
    typeof repository === "object" && repository !== null && "nameWithOwner" in repository
      ? repository.nameWithOwner
      : undefined;
  const login =
    typeof owner === "object" && owner !== null && "login" in owner ? owner.login : undefined;
  if (
    typeof name !== "string" ||
    typeof login !== "string" ||
    !login ||
    typeof headRef !== "string" ||
    !headRef.trim() ||
    typeof url !== "string"
  ) {
    throw new Error("gh pr view returned incomplete ownership metadata");
  }
  const parsedUrl = new URL(url);
  const headRepo = parseRepoSlugFromRemoteUrl(`${parsedUrl.origin}/${name}`);
  if (
    !headRepo ||
    name.toLowerCase() !== `${headRepo.owner}/${headRepo.name}`.toLowerCase() ||
    headRepo.owner.toLowerCase() !== login.toLowerCase() ||
    parsedUrl.hostname.toLowerCase() !== new URL(pr.url).hostname.toLowerCase()
  ) {
    throw new Error("gh pr view returned inconsistent head repository metadata");
  }
  let plausibleLocalHead = destinations.length === 0 && headRef === localBranch;
  for (const destination of destinations) {
    const expectedRepo = parseRepoSlugFromRemoteUrl(destination.url);
    if (!expectedRepo) throw new Error("PR ownership repository is unavailable");
    const sameRepo =
      headRepo.host.toLowerCase() === expectedRepo.host.toLowerCase() &&
      headRepo.owner.toLowerCase() === expectedRepo.owner.toLowerCase() &&
      headRepo.name.toLowerCase() === expectedRepo.name.toLowerCase();
    if (sameRepo && headRef === destination.branch) return true;
    if (sameRepo && headRef === localBranch) plausibleLocalHead = true;
  }
  if (plausibleLocalHead) throw new Error("PR ownership destination is unavailable");
  return false;
}

export async function resolveSessionPrBinding(session: SessionRecord): Promise<{
  binding: SessionPrBinding | null;
  updatedSession?: SessionRecord;
}> {
  const normalizedSession = normalizeSessionPrBinding(session);
  const localBranch = await resolvePrDiscoveryBranch(session.worktreePath, session.branch);
  const context = await readBranchDestination(session.worktreePath, localBranch);
  if (context.status !== "known") throw new Error("PR ownership context is unavailable");
  const locations = new Map<string, BranchDestination>();
  for (const destination of [context.push, context.upstream, context.pushed]) {
    if (!destination) continue;
    const repo = parseRepoSlugFromRemoteUrl(destination.url);
    const identity = repo
      ? `${repo.host}/${repo.owner}/${repo.name}`.toLowerCase()
      : destination.url;
    locations.set(`${identity}#${destination.branch}`, destination);
  }
  const destinations = [...locations.values()];
  if (normalizedSession.pr) {
    if (
      await ownsSessionPr(session.worktreePath, normalizedSession.pr, destinations, localBranch)
    ) {
      return {
        binding: normalizedSession.pr,
        ...(normalizedSession.pr !== session.pr ? { updatedSession: normalizedSession } : {}),
      };
    }
  }
  const branches =
    destinations.length > 0 ? destinations.map((destination) => destination.branch) : [localBranch];
  for (const branch of branches) {
    const binding = await discoverPrBindingForBranch(normalizedSession.worktreePath, branch);
    if (!binding) continue;
    if (!(await ownsSessionPr(session.worktreePath, binding, destinations, localBranch))) {
      throw new Error("PR discovery returned a foreign head repository or branch");
    }
    return { binding, updatedSession: { ...normalizedSession, pr: binding } };
  }
  return { binding: null };
}
