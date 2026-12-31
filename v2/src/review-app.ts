import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import { digest, parseAssessment, type InterfaceAssessment } from "./review-interface.js";
import {
  isStateBody,
  parseFeedback,
  publishLaneState,
  readStateBody,
  type ReviewFeedback,
} from "./review-state.js";
import {
  GitHubApp,
  ReviewAppError,
  integer,
  object,
  readJson,
  effectiveNativeReview,
  string,
  type AppCredentials,
} from "./github-app.js";

type Lane = "code" | "browser";
interface Config {
  repositories: string[];
  receiptRoot: string;
  code: AppCredentials;
  browser: AppCredentials;
}
interface Row {
  status: "passed" | "failed";
  evidence: string;
}
interface Attempt {
  repo: string;
  pr: number;
  lane: Lane;
  session: string;
  attempt: string;
  H: string;
  B: string;
  contractDigest: string;
  receipt: string;
  feedback?: ReviewFeedback;
}
interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT" | "LEFT";
  body: string;
}
interface Request extends Attempt {
  assessment: InterfaceAssessment;
  body: string;
  comments?: InlineComment[];
  verdict: "APPROVED" | "CHANGES_REQUESTED";
  coverage: { challenger: string; output: string; omissionsClosed: boolean } | null;
  rows: Row[];
}
interface LegacyRecovery {
  version: 1;
  digest: string;
  attempts: string[];
  session: string;
  publication: "unknown";
}
export function parseAttempt(value: unknown): Attempt {
  const data = object(value);
  if (data.lane !== "code" && data.lane !== "browser") throw new ReviewAppError("invalid-lane");
  return {
    repo: repository(data.repo),
    pr: integer(data.pr),
    lane: data.lane,
    session: identifier(data.session),
    attempt: identifier(data.attempt),
    H: hash(data.H, 40),
    B: hash(data.B, 40),
    contractDigest: hash(data.contractDigest, 64),
    receipt: string(data.receipt),
    ...(data.feedback === undefined
      ? {}
      : {
          feedback: parseFeedback(
            data.feedback,
            object(data.feedback).kind === "plan"
              ? "PENDING"
              : object(data.feedback).kind === "capability"
                ? "BLOCKED"
                : "CHANGES_REQUESTED",
          ),
        }),
  };
}

function identifier(value: unknown): string {
  const result = string(value);
  if (!/^[a-zA-Z0-9_.-]+$/.test(result)) throw new ReviewAppError("invalid-identifier");
  return result;
}
function repository(value: unknown): string {
  const result = string(value);
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(result))
    throw new ReviewAppError("invalid-repository");
  if (result.split("/").some((part) => part === "." || part === ".."))
    throw new ReviewAppError("invalid-repository");
  return result;
}
function hash(value: unknown, length: number): string {
  const result = string(value);
  if (!new RegExp(`^[a-f0-9]{${length}}$`).test(result)) throw new ReviewAppError("invalid-hash");
  return result;
}
export function parseConfig(value: unknown): Config {
  const data = object(value);
  if (!Array.isArray(data.repositories) || !data.repositories.length)
    throw new ReviewAppError("invalid-config");
  const app = (value: unknown): AppCredentials => {
    const data = object(value);
    return { appId: integer(data.appId), keyPath: string(data.keyPath) };
  };
  const config = {
    repositories: data.repositories.map(repository),
    receiptRoot: string(data.receiptRoot),
    code: app(data.code),
    browser: app(data.browser),
  };
  if (!config.receiptRoot.startsWith("/") && !config.receiptRoot.startsWith("~/"))
    throw new ReviewAppError("invalid-receipt-root");
  if (config.code.appId === config.browser.appId) throw new ReviewAppError("duplicate-apps");
  return config;
}
/** Host whose logins `GitHubApp` verifies: it only calls api.github.com. */
export const REVIEW_APP_HOST = "github.com";
export const LANE_ACTORS_RETRY_MS = 10 * 60_000;
type LaneActor = { actor: string; repositories: string[] };
const laneActors = new Map<Attempt["lane"], { pending: Promise<LaneActor>; failedAt?: number }>();
/**
 * Bot login of one `SPUR_REVIEW_APP_CONFIG` lane App for `repo` on `REVIEW_APP_HOST`; null for a
 * repo outside the config `repositories`. Each lane resolves once per process; a failure is retried
 * after `LANE_ACTORS_RETRY_MS`.
 */
export async function reviewLaneActor(lane: Attempt["lane"], repo: string): Promise<string | null> {
  let entry = laneActors.get(lane);
  if (
    !entry ||
    (entry.failedAt !== undefined && Date.now() - entry.failedAt >= LANE_ACTORS_RETRY_MS)
  ) {
    const pending = (async (): Promise<LaneActor> => {
      const path = process.env.SPUR_REVIEW_APP_CONFIG;
      if (!path) throw new ReviewAppError("app-config-missing");
      const config = parseConfig(await readJson(path));
      return {
        actor: await new GitHubApp(config[lane], "").actor(),
        repositories: config.repositories,
      };
    })();
    const created: { pending: Promise<LaneActor>; failedAt?: number } = { pending };
    entry = created;
    laneActors.set(lane, created);
    pending.catch(() => {
      created.failedAt = Date.now();
    });
  }
  const { actor, repositories } = await entry.pending;
  return repositories.some((allowed) => allowed.toLowerCase() === repo.toLowerCase())
    ? actor
    : null;
}
function parseComments(value: unknown): InlineComment[] {
  if (!Array.isArray(value)) throw new ReviewAppError("invalid-comments");
  return value.map((item: unknown): InlineComment => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new ReviewAppError("invalid-comments");
    const row = item as Record<string, unknown>;
    const side = row["side"] ?? "RIGHT";
    if (
      typeof row["path"] !== "string" ||
      !row["path"] ||
      typeof row["body"] !== "string" ||
      !row["body"] ||
      typeof row["line"] !== "number" ||
      !Number.isSafeInteger(row["line"]) ||
      row["line"] < 1 ||
      (side !== "RIGHT" && side !== "LEFT")
    )
      throw new ReviewAppError("invalid-comments");
    return { path: row["path"], line: row["line"], side, body: row["body"] };
  });
}
function footer(session: string): string {
  return `Written by Spur · ${session}`;
}
// Visible review text; the attempt trailer stays in a hidden HTML comment that admission still parses.
export function nativeReviewBody(request: Request, session: string): string {
  return request.body + nativeReviewTrailer(request, session);
}
function nativeReviewTrailer(
  request: Pick<Request, "attempt" | "lane" | "H" | "B" | "contractDigest" | "verdict">,
  session: string,
): string {
  return `\n\n<!--\n\nSpur review attempt: ${request.attempt}\nLane: ${request.lane}\nH: ${request.H}\nB: ${request.B}\nContractDigest: ${request.contractDigest}\nStatus: ${request.verdict}\n-->\n\n${footer(session)}`;
}
export function parseRequest(value: unknown): Request {
  const data = object(value);
  const attempt = parseAttempt(value);
  if (data.verdict !== "APPROVED" && data.verdict !== "CHANGES_REQUESTED")
    throw new ReviewAppError("invalid-verdict");
  if (!Array.isArray(data.rows) || !data.rows.length) throw new ReviewAppError("missing-evidence");
  const rows = data.rows.map((value: unknown): Row => {
    const row = object(value);
    if (row.status !== "passed" && row.status !== "failed")
      throw new ReviewAppError("missing-evidence");
    return { status: row.status, evidence: string(row.evidence) };
  });
  let coverage: Request["coverage"] = null;
  if (data.coverage !== undefined && data.coverage !== null) {
    const legacy = object(data.coverage);
    const challenger = identifier(legacy.challenger);
    if (challenger === attempt.session || legacy.omissionsClosed !== true)
      throw new ReviewAppError("coverage-incomplete");
    coverage = { challenger, output: string(legacy.output), omissionsClosed: true };
  }
  if (data.verdict === "APPROVED" && rows.some((row) => row.status !== "passed"))
    throw new ReviewAppError("failed-scenarios");
  if (data.verdict === "CHANGES_REQUESTED") {
    parseFeedback(data.feedback, "CHANGES_REQUESTED");
    if (!rows.some((row) => row.status === "failed"))
      throw new ReviewAppError("missing-failed-evidence");
  }
  return {
    ...attempt,
    assessment: parseAssessment(data.assessment),
    body: string(data.body),
    ...(data.comments === undefined ? {} : { comments: parseComments(data.comments) }),
    verdict: data.verdict,
    coverage,
    rows,
  };
}

function recognizeLegacy(raw: Buffer, request: Attempt): { session: string; attempts: string[] } {
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    throw new ReviewAppError("legacy-receipt-invalid");
  }
  const legacy = object(value);
  if (
    legacy.repository !== request.repo ||
    legacy.pr !== request.pr ||
    legacy.lane !== request.lane ||
    legacy.status !== "BLOCKED" ||
    legacy.reviewId !== null ||
    !Array.isArray(legacy.evidence)
  )
    throw new ReviewAppError("legacy-receipt-invalid");
  const session = identifier(legacy.session);
  const attempts = [identifier(legacy.attempt)];
  hash(legacy.H, 40);
  hash(legacy.B, 40);
  hash(legacy.contractDigest, 64);
  if (legacy.localVerdict === "APPROVED" || legacy.localConclusion === "APPROVED") {
    const text = (value: unknown) => typeof value === "string" && value.length > 0;
    const time = (value: unknown) => text(value) && Number.isFinite(Date.parse(String(value)));
    const exact = (value: Record<string, unknown>, keys: string[]) =>
      Object.keys(value).length === keys.length &&
      Object.keys(value).every((key) => keys.includes(key));
    const common = [
      "repository",
      "pr",
      "lane",
      "session",
      "attempt",
      "H",
      "B",
      "contractDigest",
      "status",
      "evidence",
      "reviewId",
    ];
    const lineage = [
      ...common,
      "localVerdict",
      "prior",
      "requestNote",
      "publication",
      "notification",
      "head",
      "base",
      "delta",
    ];
    const reason = [...common, "localVerdict", "reason", "updatedAt"];
    if (exact(legacy, lineage) || exact(legacy, reason)) {
      if (legacy.localVerdict !== "APPROVED" || !legacy.evidence.length)
        throw new ReviewAppError("legacy-receipt-invalid");
      if (exact(legacy, lineage)) {
        const prior = object(legacy.prior);
        const publication = object(legacy.publication);
        const delta = object(legacy.delta);
        if (
          !exact(prior, ["attempt", "H", "B", "localVerdict", "status"]) ||
          prior.localVerdict !== "APPROVED" ||
          prior.status !== "BLOCKED" ||
          !exact(publication, ["attempted", "result", "appStatus", "prerequisite"]) ||
          publication.attempted !== null ||
          ![publication.result, publication.appStatus, publication.prerequisite].every(text) ||
          !exact(delta, ["from", "commits", "kind", "conflicts", "checks"]) ||
          ![delta.from, delta.kind, delta.conflicts, delta.checks].every(text) ||
          !Array.isArray(delta.commits) ||
          !delta.commits.length ||
          !delta.commits.every(text) ||
          !text(legacy.requestNote) ||
          !text(legacy.notification) ||
          !legacy.evidence.every((value) => {
            const row = object(value);
            return (
              exact(row, ["id", "requirement", "action", "result", "status"]) &&
              Object.values(row).every(text) &&
              ["PASS", "NOTE", "RETAINED"].includes(String(row.status))
            );
          })
        )
          throw new ReviewAppError("legacy-receipt-invalid");
        hash(legacy.head, 40);
        hash(legacy.base, 40);
        hash(prior.H, 40);
        hash(prior.B, 40);
        attempts.push(identifier(prior.attempt));
      } else if (
        !text(legacy.reason) ||
        !time(legacy.updatedAt) ||
        !legacy.evidence.every((value) => {
          const row = object(value);
          const common = ["id", "requirement", "variant", "action", "result"];
          return (
            Object.values(row).every(text) &&
            (exact(row, [...common, "artifact", "retainedFrom", "rationale"]) ||
              exact(row, [...common, "artifact"]) ||
              (exact(row, [...common, "status"]) && row.status === "PASS"))
          );
        })
      )
        throw new ReviewAppError("legacy-receipt-invalid");
      return {
        session,
        attempts: [...new Set(attempts)],
      };
    }
    const diagnostic = [
      ...common,
      "localVerdict",
      "publication",
      "notification",
      "lastDeltaCheck",
      "deltaNote",
      "updatedAt",
    ];
    const conclusion = [
      ...common,
      "localConclusion",
      "publicationBlockReason",
      "ownerNotification",
      "updatedAt",
    ];
    if (
      (!exact(legacy, diagnostic) && !exact(legacy, conclusion)) ||
      !time(legacy.updatedAt) ||
      !legacy.evidence.length
    )
      throw new ReviewAppError("legacy-receipt-invalid");
    if (exact(legacy, diagnostic)) {
      if (
        legacy.localVerdict !== "APPROVED" ||
        !text(legacy.publication) ||
        !legacy.evidence.every(text) ||
        !text(legacy.notification) ||
        !time(legacy.lastDeltaCheck) ||
        !text(legacy.deltaNote)
      )
        throw new ReviewAppError("legacy-receipt-invalid");
    } else if (
      legacy.localConclusion !== "APPROVED" ||
      !text(legacy.publicationBlockReason) ||
      !text(legacy.ownerNotification) ||
      !legacy.evidence.every((value) => {
        const row = object(value);
        const keys = ["id", "boundary", "action", "expected", "status", "artifact"];
        return (
          Object.keys(row).length === keys.length &&
          Object.keys(row).every((key) => keys.includes(key)) &&
          [row.id, row.boundary, row.action, row.expected].every(text) &&
          row.status === "PASS" &&
          (row.artifact === null || text(row.artifact))
        );
      })
    )
      throw new ReviewAppError("legacy-receipt-invalid");
    return {
      session,
      attempts,
    };
  }
  const keys = new Set([
    "repository",
    "pr",
    "lane",
    "session",
    "attempt",
    "H",
    "B",
    "contractDigest",
    "status",
    "evidence",
    "reviewId",
    "environment",
    "delta",
    "scenarioMatrix",
    "exclusions",
    "coverageChallenge",
    "publicationPrerequisite",
    "checks",
    "localVerdict",
    "publicationVerdict",
    "updatedAt",
    "blockers",
    "publication",
    "freshness",
    "screenshotSelfAnalysis",
    "manualChecks",
    "notification",
    "selfVerify",
    "wakeReconciliation",
    "previousAttempt",
    "newEnvironmentScope",
    "resolvedBlockers",
    "retainedEvidence",
    "excludedEvidence",
    "cleanupEvidence",
    "ledger",
  ]);
  if (
    Object.keys(legacy).some((key) => !keys.has(key)) ||
    legacy.localVerdict !== "FAIL" ||
    legacy.publicationVerdict !== "BLOCKED"
  )
    throw new ReviewAppError("legacy-receipt-invalid");
  if (legacy.wakeReconciliation !== undefined) {
    const wake = object(legacy.wakeReconciliation);
    if (wake.newAttempt !== undefined && typeof wake.newAttempt !== "boolean")
      throw new ReviewAppError("legacy-receipt-invalid");
  }
  if (legacy.previousAttempt !== undefined) attempts.push(identifier(legacy.previousAttempt));
  return { session, attempts: [...new Set(attempts)] };
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function legacyArchive(canonical: string, sha256: string): string {
  return `${canonical}.legacy-${sha256}`;
}

async function readLegacyArchive(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0)
      throw new ReviewAppError("legacy-archive-invalid");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function checkLegacyArchive(path: string, raw: Buffer): Promise<boolean> {
  try {
    if (!(await readLegacyArchive(path)).equals(raw))
      throw new ReviewAppError("legacy-archive-invalid");
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return false;
    throw new ReviewAppError("legacy-archive-invalid");
  }
}

async function archiveLegacy(canonical: string, sha256: string, raw: Buffer): Promise<void> {
  const archive = legacyArchive(canonical, sha256);
  let stage: string | undefined;
  try {
    if (await checkLegacyArchive(archive, raw)) {
      await syncDirectory(dirname(canonical));
      return;
    }
    stage = await mkdtemp(join(dirname(canonical), ".review-"));
    const temp = join(stage, "legacy.json");
    await writeFile(temp, raw, { mode: 0o600, flag: "wx", flush: true });
    try {
      await link(temp, archive);
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST")
        throw error;
    }
    if (!(await checkLegacyArchive(archive, raw)))
      throw new ReviewAppError("legacy-archive-invalid");
    await syncDirectory(dirname(canonical));
  } catch {
    throw new ReviewAppError("legacy-archive-invalid");
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

async function validateLegacyRecovery(
  value: unknown,
  canonical: string,
  request: Attempt,
  retired: string[],
): Promise<LegacyRecovery> {
  const recovery = object(value);
  if (
    Object.keys(recovery).some(
      (key) => !["version", "digest", "attempts", "session", "publication"].includes(key),
    ) ||
    recovery.version !== 1 ||
    recovery.publication !== "unknown" ||
    !Array.isArray(recovery.attempts) ||
    recovery.attempts.length === 0 ||
    !recovery.attempts.every(
      (attempt) => typeof attempt === "string" && /^[a-zA-Z0-9_.-]+$/.test(attempt),
    ) ||
    new Set(recovery.attempts).size !== recovery.attempts.length ||
    !recovery.attempts.every((attempt) => retired.includes(attempt))
  )
    throw new ReviewAppError("receipt-state-invalid");
  const sha256 = hash(recovery.digest, 64);
  const session = identifier(recovery.session);
  const raw = await readLegacyArchive(legacyArchive(canonical, sha256));
  if (createHash("sha256").update(raw).digest("hex") !== sha256)
    throw new ReviewAppError("legacy-archive-invalid");
  const legacy = recognizeLegacy(raw, request);
  if (
    session !== legacy.session ||
    JSON.stringify(recovery.attempts) !== JSON.stringify(legacy.attempts)
  )
    throw new ReviewAppError("receipt-state-invalid");
  return {
    version: 1,
    digest: sha256,
    attempts: legacy.attempts,
    session,
    publication: "unknown",
  };
}

function client(config: Config, repo: string, lane: Lane, transport?: typeof fetch): GitHubApp {
  if (!config.repositories.includes(repo)) throw new ReviewAppError("repository-not-allowed");
  return new GitHubApp(config[lane], repo, transport);
}

export async function appStatus(config: Config, repo: string, transport?: typeof fetch) {
  repository(repo);
  const results = [];
  for (const lane of ["code", "browser"] as const) {
    try {
      results.push({
        lane,
        status: "OK",
        ...(await client(config, repo, lane, transport).authenticate()),
      });
    } catch (error) {
      results.push({
        lane,
        status: "BLOCKED",
        reason: error instanceof ReviewAppError ? error.category : "internal",
      });
    }
  }
  return results;
}

export function publishReview(
  config: Config,
  request: Request,
  session: string | undefined,
  transport?: typeof fetch,
) {
  return transitionReview(config, request, session, "publish", transport);
}
export function prepareReview(
  config: Config,
  request: Attempt,
  session: string | undefined,
  transport?: typeof fetch,
) {
  return transitionReview(config, request, session, "prepare", transport);
}
export function blockReview(
  config: Config,
  request: Attempt,
  session: string | undefined,
  transport?: typeof fetch,
) {
  return transitionReview(config, request, session, "block", transport);
}
export function recoverReview(
  config: Config,
  request: Attempt,
  session: string | undefined,
  legacySha256: string,
  transport?: typeof fetch,
) {
  hash(legacySha256, 64);
  return transitionReview(config, request, session, "recover", transport, legacySha256);
}
interface ReplyRequest {
  repo: string;
  pr: number;
  lane: Lane;
  session: string;
  comment: number;
  body: string;
  resolve: boolean;
}
export function parseReply(value: unknown): ReplyRequest {
  const data = object(value);
  if (data.lane !== "code" && data.lane !== "browser") throw new ReviewAppError("invalid-lane");
  if (typeof data.resolve !== "boolean") throw new ReviewAppError("invalid-request");
  return {
    repo: repository(data.repo),
    pr: integer(data.pr),
    lane: data.lane,
    session: identifier(data.session),
    comment: integer(data.comment),
    body: string(data.body),
    resolve: data.resolve,
  };
}
const RESOLVE_THREAD = `mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}`;

class ThreadGraphqlError extends ReviewAppError {
  constructor(
    readonly errorCount: number | undefined,
    readonly errorKinds: string[],
  ) {
    super("graphql-errors");
  }
}

function threadGraphqlResult(value: unknown): Record<string, unknown> {
  const result = object(value);
  if (result["errors"] !== undefined) {
    const errors = result["errors"];
    const entries: unknown[] = Array.isArray(errors) ? errors.slice(0, 20) : [];
    const errorKinds = new Set<string>();
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null || !("type" in entry)) continue;
      const type = entry.type;
      if (type === "FORBIDDEN" || type === "NOT_FOUND" || type === "RATE_LIMITED")
        errorKinds.add(type);
    }
    throw new ThreadGraphqlError(Array.isArray(errors) ? entries.length : undefined, [
      ...errorKinds,
    ]);
  }
  return object(result["data"]);
}

function threadDiagnostic(error: unknown) {
  if (error instanceof ThreadGraphqlError) {
    return {
      reason: "graphql-errors" as const,
      ...(error.errorCount === undefined ? {} : { errorCount: error.errorCount }),
      ...(error.errorKinds.length === 0 ? {} : { errorKinds: error.errorKinds }),
    };
  }
  if (!(error instanceof ReviewAppError)) return { reason: "internal" as const };
  const httpStatus = /^http-([45]\d\d)$/.exec(error.category)?.[1];
  if (httpStatus) return { reason: "http-error" as const, httpStatus: Number(httpStatus) };
  switch (error.category) {
    case "ambiguous-write":
    case "network":
      return { reason: "transport-unknown" as const };
    case "invalid-response":
      return { reason: "invalid-response" as const };
    default:
      return { reason: "internal" as const };
  }
}

async function findReviewThread(
  app: GitHubApp,
  request: Pick<ReplyRequest, "repo" | "pr">,
  root: number | string,
) {
  const [owner, name] = request.repo.split("/");
  const field = typeof root === "number" ? "databaseId" : "id";
  const query = `query($owner:String!,$name:String!,$pr:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id isResolved comments(first:1){nodes{${field}}}}}}}}`;
  let cursor: string | null = null;
  let nextPage = true;
  const seen = new Set<string>();
  while (nextPage) {
    const page = threadGraphqlResult(
      await app.request("/graphql", "POST", {
        query,
        variables: { owner, name, pr: request.pr, cursor },
      }),
    );
    const threads = object(object(object(page["repository"])["pullRequest"])["reviewThreads"]);
    const nodes = threads["nodes"];
    if (!Array.isArray(nodes)) throw new ReviewAppError("invalid-response");
    for (const node of nodes) {
      const row = object(node);
      const first = object(row["comments"])["nodes"];
      if (!Array.isArray(first)) throw new ReviewAppError("invalid-response");
      if (first[0] !== undefined && object(first[0])[field] === root) {
        const isResolved = row["isResolved"];
        const id = string(row["id"]);
        if (typeof isResolved !== "boolean" || !/^[A-Za-z0-9_+=-]{1,256}$/.test(id))
          throw new ReviewAppError("invalid-response");
        return { id, isResolved };
      }
    }
    const info = object(threads["pageInfo"]);
    if (typeof info["hasNextPage"] !== "boolean") throw new ReviewAppError("invalid-response");
    nextPage = info["hasNextPage"];
    if (nextPage) {
      cursor = string(info["endCursor"]);
      if (seen.has(cursor)) throw new ReviewAppError("invalid-response");
      seen.add(cursor);
    }
  }
  return null;
}

// Answers a thread this lane App opened and optionally resolves it; never touches another author's thread.
export async function replyThread(
  config: Config,
  input: unknown,
  session: string | undefined,
  transport?: typeof fetch,
) {
  const request = parseReply(input);
  if (session !== request.session) throw new ReviewAppError("session-mismatch");
  const app = client(config, request.repo, request.lane, transport);
  const access = await app.authenticate();
  const path = `/repos/${request.repo}/pulls`;
  const root = object(await app.request(`${path}/comments/${request.comment}`));
  const pullUrl = root["pull_request_url"];
  if (
    object(root["user"])["login"] !== access.actor ||
    (root["in_reply_to_id"] !== undefined && root["in_reply_to_id"] !== null) ||
    typeof pullUrl !== "string" ||
    !pullUrl.endsWith(`/pulls/${request.pr}`)
  )
    throw new ReviewAppError("thread-not-owned");
  const body = `${request.body}\n\n${footer(request.session)}`;
  const existing = (await app.history(`${path}/${request.pr}/comments`)).find((value) => {
    const row = object(value);
    return (
      object(row["user"])["login"] === access.actor &&
      row["in_reply_to_id"] === request.comment &&
      row["body"] === body
    );
  });
  const replyId = integer(
    object(
      existing ??
        (await app.request(`${path}/${request.pr}/comments/${request.comment}/replies`, "POST", {
          body,
        })),
    )["id"],
  );
  if (!request.resolve) return { status: "REPLIED" as const, replyId, threadId: null };
  const partial = (
    stage: "thread-lookup" | "thread-resolve",
    outcome: "not-submitted" | "unknown" | "unresolved",
    threadId: string | null,
    diagnostic: ReturnType<typeof threadDiagnostic> | { reason: "not-found" | "still-unresolved" },
  ) => ({
    status: "PARTIAL" as const,
    replyId,
    threadId,
    resolution: { stage, outcome, ...diagnostic },
  });
  let thread: Awaited<ReturnType<typeof findReviewThread>>;
  try {
    thread = await findReviewThread(app, request, request.comment);
  } catch (error) {
    return partial("thread-lookup", "not-submitted", null, threadDiagnostic(error));
  }
  if (!thread) return partial("thread-lookup", "not-submitted", null, { reason: "not-found" });
  if (!thread.isResolved) {
    try {
      const result = threadGraphqlResult(
        await app.request("/graphql", "POST", {
          query: RESOLVE_THREAD,
          variables: { id: thread.id },
        }),
      );
      const resolved = object(object(result["resolveReviewThread"])["thread"]);
      if (resolved["id"] !== thread.id || typeof resolved["isResolved"] !== "boolean")
        throw new ReviewAppError("invalid-response");
      if (!resolved["isResolved"])
        return partial("thread-resolve", "unresolved", thread.id, { reason: "still-unresolved" });
    } catch (error) {
      return partial("thread-resolve", "unknown", thread.id, threadDiagnostic(error));
    }
  }
  return { status: "RESOLVED" as const, replyId, threadId: thread.id };
}

function parseResolution(value: unknown) {
  const data = object(value);
  if (data.lane !== "code" && data.lane !== "browser") throw new ReviewAppError("invalid-lane");
  const lane: Lane = data.lane;
  const threadId = string(data.threadId);
  if (!/^[A-Za-z0-9_+=-]{1,256}$/.test(threadId)) throw new ReviewAppError("invalid-thread-id");
  const request = {
    repo: repository(data.repo),
    pr: integer(data.pr),
    repositoryId: integer(data.repositoryId),
    lane,
    session: identifier(data.session),
    correlation: identifier(data.correlation),
    H: hash(data.H, 40),
    B: hash(data.B, 40),
    contractDigest: hash(data.contractDigest, 64),
    appId: integer(data.appId),
    installationId: integer(data.installationId),
    comment: integer(data.comment),
    threadId,
    replyId: integer(data.replyId),
    replySession: identifier(data.replySession),
    replyBodySha256: hash(data.replyBodySha256, 64),
    reviewId: integer(data.reviewId),
  };
  if (Object.keys(data).some((key) => !Object.hasOwn(request, key)))
    throw new ReviewAppError("invalid-resolve-request");
  return request;
}

class ResolveRevisionChanged extends ReviewAppError {
  constructor(readonly observed: { H: string; B: string }) {
    super("revision-changed");
  }
}

async function recordResolution(path: string, data: object): Promise<boolean> {
  const stage = await mkdtemp(join(dirname(path), ".resolve-"));
  try {
    const temp = join(stage, "record.json");
    await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: "wx", flush: true });
    try {
      await link(temp, path);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "EEXIST")
        return false;
      throw error;
    }
    await syncDirectory(dirname(path));
    return true;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function readResolutionIntent(path: string): Promise<Record<string, unknown> | null> {
  try {
    return object(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return null;
    throw new ReviewAppError("resolve-intent-invalid");
  }
}

async function canRetryResolution(
  intentPath: string,
  outcomePath: string,
  request: Pick<
    ReturnType<typeof parseResolution>,
    "repositoryId" | "pr" | "comment" | "correlation"
  >,
) {
  try {
    const intent = await readResolutionIntent(intentPath);
    if (!intent) return false;
    const outcome = object(await readJson(outcomePath));
    return (
      intent.version === 1 &&
      intent.status === "UNKNOWN" &&
      intent.repositoryId === request.repositoryId &&
      intent.pr === request.pr &&
      intent.comment === request.comment &&
      typeof intent.correlation === "string" &&
      intent.correlation !== request.correlation &&
      outcome.status === "NOT_SUBMITTED" &&
      outcome.submissionAttempted === false &&
      outcome.acknowledged === false &&
      Object.entries(intent).every(([key, value]) => key === "status" || outcome[key] === value)
    );
  } catch (error) {
    if (error instanceof ReviewAppError) return false;
    throw error;
  }
}

export async function resolveAcceptedThread(
  config: Config,
  input: unknown,
  session: string | undefined,
  transport?: typeof fetch,
) {
  const request = parseResolution(input);
  if (request.session !== session) throw new ReviewAppError("session-mismatch");
  const app = client(config, request.repo, request.lane, transport);
  const access = await app.authenticate();
  if (
    access.appId !== request.appId ||
    access.installationId !== request.installationId ||
    access.repositoryId !== request.repositoryId
  )
    throw new ReviewAppError("resolve-identity-mismatch");

  const repoPath = `/repos/${request.repo}`;
  const prPath = `${repoPath}/pulls/${request.pr}`;
  const root = config.receiptRoot;
  const receiptRoot = await realpath(root.startsWith("~/") ? join(homedir(), root.slice(2)) : root);
  const receiptDir = join(receiptRoot, request.repo.toLowerCase(), String(request.pr));
  // The verified root comment is the stable thread key across correlations, lanes and revisions.
  const key = `resolve-${request.repositoryId}-${request.pr}-${request.comment}`;

  const fresh = async () => {
    const pr = object(await app.request(prPath));
    const base = object(pr.base);
    const repo = object(base.repo);
    if (
      pr.number !== request.pr ||
      repo.id !== request.repositoryId ||
      string(repo.full_name).toLowerCase() !== request.repo.toLowerCase()
    )
      throw new ReviewAppError("resolve-pr-mismatch");
    const observed = { H: hash(object(pr.head).sha, 40), B: hash(base.sha, 40) };
    if (observed.H !== request.H || observed.B !== request.B)
      throw new ResolveRevisionChanged(observed);
    if (pr.state !== "open") throw new ReviewAppError("resolve-pr-closed");
    if (object(pr.user).login === access.actor) throw new ReviewAppError("self-author");
  };
  const isApp = (row: Record<string, unknown>) => {
    const user = object(row.user);
    const viaApp = row.performed_via_github_app;
    return (
      user.login === access.actor &&
      user.type === "Bot" &&
      (viaApp === undefined || viaApp === null || object(viaApp).id === access.appId)
    );
  };
  const verify = async () => {
    await fresh();
    const receipt = object(await readJson(join(receiptDir, `${request.lane}.json`)));
    const approvalAttempt = identifier(receipt.attempt);
    const approvalSession = identifier(receipt.session);
    if (
      receipt.repository !== request.repo ||
      receipt.PR !== request.pr ||
      receipt.lane !== request.lane ||
      receipt.H !== request.H ||
      receipt.B !== request.B ||
      receipt.contractDigest !== request.contractDigest ||
      receipt.appId !== request.appId ||
      receipt.status !== "APPROVED" ||
      receipt.reviewId !== request.reviewId ||
      object(receipt.feedbackPublication).status !== "confirmed"
    )
      throw new ReviewAppError("resolve-approval-receipt-mismatch");

    const finding = object(await app.request(`${repoPath}/pulls/comments/${request.comment}`));
    const reply = object(await app.request(`${repoPath}/pulls/comments/${request.replyId}`));
    const pullUrl = `https://api.github.com${prPath}`.toLowerCase();
    if (
      !isApp(finding) ||
      !isApp(reply) ||
      finding.id !== request.comment ||
      reply.id !== request.replyId ||
      (finding.in_reply_to_id !== undefined && finding.in_reply_to_id !== null) ||
      reply.in_reply_to_id !== request.comment ||
      string(finding.pull_request_url).toLowerCase() !== pullUrl ||
      string(reply.pull_request_url).toLowerCase() !== pullUrl
    )
      throw new ReviewAppError("resolve-comment-mismatch");
    const actorId = integer(object(finding.user).id);
    const body = string(reply.body);
    const provenance = `\n\n${footer(request.replySession)}`;
    if (
      object(reply.user).id !== actorId ||
      !body.endsWith(provenance) ||
      createHash("sha256").update(body).digest("hex") !== request.replyBodySha256
    )
      throw new ReviewAppError("resolve-reply-mismatch");
    const verification = /^Verified in ([a-f0-9]{7,40})\.$/.exec(
      body.slice(0, -provenance.length),
    )?.[1];
    if (!verification) throw new ReviewAppError("resolve-verification-missing");
    const verifiedCommit =
      verification.length === 40
        ? verification
        : hash(object(await app.request(`${repoPath}/commits/${verification}`)).sha, 40);
    if (!verifiedCommit.startsWith(verification))
      throw new ReviewAppError("resolve-verification-mismatch");
    if (verifiedCommit !== request.H) {
      const ancestry = object(
        await app.request(`${repoPath}/compare/${verifiedCommit}...${request.H}`),
      );
      if (ancestry.status !== "ahead" || object(ancestry.merge_base_commit).sha !== verifiedCommit)
        throw new ReviewAppError("resolve-verification-mismatch");
    }

    const trailer = nativeReviewTrailer(
      { ...request, attempt: approvalAttempt, verdict: "APPROVED" },
      approvalSession,
    );
    const matchesApproval = (row: Record<string, unknown>) =>
      row.id === request.reviewId &&
      isApp(row) &&
      object(row.user).id === actorId &&
      row.state === "APPROVED" &&
      row.commit_id === request.H &&
      string(row.body).endsWith(trailer);
    const states = (await app.history(`${repoPath}/issues/${request.pr}/comments`))
      .map(object)
      .filter(
        (row) =>
          object(row.user).login === access.actor &&
          typeof row.body === "string" &&
          isStateBody(row.body),
      )
      .sort((a, b) => integer(b.id) - integer(a.id));
    const latest = states[0];
    if (!latest || !isApp(latest) || object(latest.user).id !== actorId)
      throw new ReviewAppError("resolve-lane-state-missing");
    const state = readStateBody(string(latest.body));
    if (
      state.repo !== request.repo ||
      state.pr !== request.pr ||
      state.lane !== request.lane ||
      state.H !== request.H ||
      state.B !== request.B ||
      state.status !== "APPROVED" ||
      state.reviewId !== request.reviewId ||
      state.session !== approvalSession ||
      state.attempt !== approvalAttempt ||
      state.evidenceDigest !== digest({ rows: receipt.evidence, coverage: receipt.coverage })
    )
      throw new ReviewAppError("resolve-lane-state-mismatch");
    const effective = effectiveNativeReview(await app.history(`${prPath}/reviews`), {
      login: access.actor,
    });
    if (
      !effective ||
      !matchesApproval(effective) ||
      !matchesApproval(object(await app.request(`${prPath}/reviews/${request.reviewId}`)))
    )
      throw new ReviewAppError("resolve-native-approval-mismatch");

    // GraphQL databaseId is a signed 32-bit Int. Bind the authenticated REST root by node ID.
    const thread = await findReviewThread(app, request, string(finding.node_id));
    if (!thread || thread.id !== request.threadId)
      throw new ReviewAppError("resolve-thread-mismatch");
    await fresh();
    return thread;
  };

  const readback = { ...request, version: 1 };
  const stemFor = (generation: number) =>
    join(receiptRoot, generation === 1 ? key : `${key}.${generation}`);
  if ((await verify()).isResolved) {
    let recordedGeneration: number | null = null;
    try {
      for (let generation = 1; ; generation++) {
        const intent = await readResolutionIntent(`${stemFor(generation)}.intent.json`);
        if (!intent) break;
        const matches = Object.entries(request).every(
          ([field, value]) =>
            field === "session" || field === "correlation" || intent[field] === value,
        );
        recordedGeneration =
          matches &&
          intent.version === 1 &&
          intent.status === "UNKNOWN" &&
          intent.generation === generation
            ? generation
            : null;
      }
    } catch (error) {
      if (!(error instanceof ReviewAppError)) throw error;
      recordedGeneration = null;
    }
    return {
      ...readback,
      status: "ALREADY_RESOLVED",
      generation: recordedGeneration,
      observedResolved: true,
    };
  }
  let generation = 1;
  let outcomePath: string;
  for (;;) {
    const stem = stemFor(generation);
    const intentPath = `${stem}.intent.json`;
    outcomePath = `${stem}.outcome.json`;
    if (await recordResolution(intentPath, { ...readback, generation, status: "UNKNOWN" })) break;
    if (!(await canRetryResolution(intentPath, outcomePath, request)))
      return { ...readback, generation, status: "UNKNOWN", reason: "prior-submission-intent" };
    generation++;
  }

  let submissionAttempted = false;
  let acknowledged = false;
  let observedResolved: boolean | undefined;
  let observationError: unknown;
  let mutationError: unknown;
  try {
    observedResolved = (await verify()).isResolved;
    if (!observedResolved) {
      submissionAttempted = true;
      observedResolved = undefined;
      try {
        const result = threadGraphqlResult(
          await app.submitOnce("/graphql", {
            query: RESOLVE_THREAD,
            variables: { id: request.threadId },
          }),
        );
        const thread = object(object(result.resolveReviewThread).thread);
        if (thread.id !== request.threadId || thread.isResolved !== true)
          throw new ReviewAppError("invalid-response");
        acknowledged = true;
      } catch (error) {
        mutationError = error;
      }
      observedResolved = (await verify()).isResolved;
    }
  } catch (error) {
    observationError = error;
  }
  let status: "ALREADY_RESOLVED" | "NOT_SUBMITTED" | "RESOLVED" | "UNKNOWN" | "DRIFT";
  if (!submissionAttempted) status = observedResolved ? "ALREADY_RESOLVED" : "NOT_SUBMITTED";
  else if (!acknowledged) status = "UNKNOWN";
  else if (observationError instanceof ResolveRevisionChanged) status = "DRIFT";
  else status = observedResolved ? "RESOLVED" : "UNKNOWN";
  const result = {
    ...readback,
    generation,
    status,
    submissionAttempted,
    acknowledged,
    observedResolved,
    ...(mutationError ? { mutation: threadDiagnostic(mutationError) } : {}),
    ...(observationError
      ? {
          reason:
            observationError instanceof ReviewAppError ? observationError.category : "internal",
        }
      : {}),
    ...(observationError instanceof ResolveRevisionChanged
      ? { observed: observationError.observed }
      : {}),
  };
  if (!(await recordResolution(outcomePath, result)))
    throw new ReviewAppError("resolve-outcome-conflict");
  return result;
}

async function transitionReview(
  config: Config,
  request: Attempt | Request,
  session: string | undefined,
  action: "prepare" | "block" | "publish" | "recover",
  transport?: typeof fetch,
  legacySha256?: string,
) {
  if (session !== request.session) throw new ReviewAppError("session-mismatch");
  if (action === "recover") hash(legacySha256, 64);
  request =
    action === "publish"
      ? parseRequest(request)
      : {
          ...parseAttempt(request),
          feedback: parseFeedback(request.feedback, action === "block" ? "BLOCKED" : "PENDING"),
        };
  const app = client(config, request.repo, request.lane, transport);
  const path = `/repos/${request.repo}/pulls/${request.pr}`;
  const expand = (path: string) =>
    resolve(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
  let canonical: string;
  try {
    const root = expand(config.receiptRoot);
    await mkdir(root, { recursive: true, mode: 0o700 });
    canonical = join(
      await realpath(root),
      request.repo.toLowerCase(),
      String(request.pr),
      `${request.lane}.json`,
    );
    await mkdir(dirname(canonical), { recursive: true, mode: 0o700 });
    const requested = join(
      await realpath(dirname(expand(request.receipt))),
      request.receipt.split("/").at(-1) ?? "",
    );
    if (requested !== canonical) throw new ReviewAppError("receipt-path-mismatch");
  } catch {
    throw new ReviewAppError("receipt-path-mismatch");
  }
  const lock = `${canonical}.lock`;
  let handle;
  try {
    handle = await open(lock, "wx", 0o600);
  } catch {
    throw new ReviewAppError("attempt-locked");
  }
  const release = async () => {
    try {
      await handle.close();
      await rm(lock);
    } catch {
      throw new ReviewAppError("receipt-lock-cleanup");
    }
  };
  const receipt = {
    repository: request.repo,
    PR: request.pr,
    lane: request.lane,
    session: request.session,
    attempt: request.attempt,
    H: request.H,
    B: request.B,
    contractDigest: request.contractDigest,
    status: "PENDING",
    localVerdict: action === "publish" && "verdict" in request ? request.verdict : null,
    evidence: action === "publish" && "rows" in request ? request.rows : [],
    coverage: action === "publish" && "coverage" in request ? request.coverage : null,
    reviewId: null as number | null,
    reason: "",
    inputDigest:
      action === "publish" && "body" in request
        ? createHash("sha256")
            .update(
              JSON.stringify({ ...request, receipt: canonical, appId: config[request.lane].appId }),
            )
            .digest("hex")
        : null,
    appId: config[request.lane].appId,
    reviewBlocked: false,
    mutationStarted: false,
    supersededAttempts: [] as string[],
    legacyRecovery: undefined as LegacyRecovery | undefined,
    feedback: action === "publish" ? undefined : request.feedback,
    localFeedback:
      action === "publish" && "verdict" in request && request.verdict === "CHANGES_REQUESTED"
        ? request.feedback
        : undefined,
    preparedFeedback: action === "prepare" || action === "recover" ? request.feedback : undefined,
    feedbackPublication: { status: "unconfirmed" } as
      | { status: "unconfirmed" | "confirmed" | "failed"; error?: string }
      | null
      | undefined,
  };
  let ownsAttempt = false;
  let recoverySnapshot: Buffer | undefined;
  const checkSnapshot = async (expected: Buffer) => {
    if (!(await readFile(canonical)).equals(expected))
      throw new ReviewAppError("receipt-state-invalid");
  };
  const save = async () => {
    let stage: string | undefined;
    try {
      stage = await mkdtemp(join(dirname(canonical), ".review-"));
      const temp = join(stage, "receipt.json");
      const raw = Buffer.from(JSON.stringify(receipt, null, 2));
      await writeFile(temp, raw, {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      if (recoverySnapshot) await checkSnapshot(recoverySnapshot);
      await rename(temp, canonical);
      if (recoverySnapshot) recoverySnapshot = raw;
      if (action === "recover") {
        ownsAttempt = true;
        await syncDirectory(dirname(canonical));
      }
    } catch {
      throw new ReviewAppError("receipt-write");
    } finally {
      if (stage)
        await rm(stage, { recursive: true, force: true }).catch(() => {
          throw new ReviewAppError("receipt-temp-cleanup");
        });
    }
  };
  const announce = async (persist = true) => {
    receipt.feedbackPublication = { status: "unconfirmed" };
    const feedback = receipt.status === "APPROVED" ? undefined : receipt.feedback;
    try {
      await publishLaneState(app, {
        version: 1,
        repo: request.repo,
        pr: request.pr,
        lane: request.lane,
        session: request.session,
        attempt: request.attempt,
        H: request.H,
        B: request.B,
        status: receipt.status as "PENDING" | "BLOCKED" | "APPROVED" | "CHANGES_REQUESTED",
        evidenceDigest: digest(
          receipt.status === "PENDING"
            ? { rows: [], coverage: null }
            : { rows: receipt.evidence, coverage: receipt.coverage },
        ),
        reviewId: receipt.reviewId,
        assessment:
          receipt.status !== "PENDING" && "assessment" in request ? request.assessment : null,
        ...(feedback === undefined ? {} : { feedback }),
      });
      receipt.feedbackPublication = { status: "confirmed" };
    } catch (error) {
      receipt.feedbackPublication = {
        status: "failed",
        error: error instanceof ReviewAppError ? error.category : "internal",
      };
      if (persist) await save();
      throw error;
    }
    if (persist) await save();
  };
  const fresh = async (actor: string) => {
    const pr = object(await app.request(path));
    if (
      object(pr.head).sha !== request.H ||
      object(pr.base).sha !== request.B ||
      pr.state !== "open"
    )
      throw new ReviewAppError("revision-changed");
    if (object(pr.user).login === actor) throw new ReviewAppError("self-author");
  };
  const recoveryPreflight = async () => {
    const access = await app.authenticate();
    await fresh(access.actor);
    if ((await app.history(`${path}/reviews`)).length !== 0)
      throw new ReviewAppError("legacy-publication-conflict");
    await fresh(access.actor);
  };
  try {
    let previous: unknown;
    let previousRaw: Buffer | undefined;
    try {
      const raw = await readFile(canonical);
      previousRaw = raw;
      if (
        action === "recover" &&
        legacySha256 !== undefined &&
        createHash("sha256").update(raw).digest("hex") === legacySha256
      ) {
        const legacy = recognizeLegacy(raw, request);
        if (legacy.attempts.includes(request.attempt))
          throw new ReviewAppError("attempt-superseded");
        await checkLegacyArchive(legacyArchive(canonical, legacySha256), raw);
        await recoveryPreflight();
        await checkSnapshot(raw);
        recoverySnapshot = raw;
        await archiveLegacy(canonical, legacySha256, raw);
        receipt.supersededAttempts = legacy.attempts;
        receipt.legacyRecovery = {
          version: 1,
          digest: legacySha256,
          attempts: legacy.attempts,
          session: legacy.session,
          publication: "unknown",
        };
      } else previous = JSON.parse(raw.toString("utf8")) as unknown;
    } catch (error) {
      if (action === "recover" && error instanceof ReviewAppError) throw error;
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT")
        throw new ReviewAppError("receipt-state-invalid");
    }
    if (previous !== undefined) {
      const prior = object(previous);
      if (
        prior.repository !== request.repo ||
        prior.PR !== request.pr ||
        prior.lane !== request.lane ||
        !Array.isArray(prior.supersededAttempts) ||
        !prior.supersededAttempts.every(
          (value) => typeof value === "string" && /^[a-zA-Z0-9_.-]+$/.test(value),
        ) ||
        new Set(prior.supersededAttempts).size !== prior.supersededAttempts.length ||
        prior.supersededAttempts.includes(prior.attempt) ||
        typeof prior.attempt !== "string" ||
        !/^[a-zA-Z0-9_.-]+$/.test(prior.attempt) ||
        typeof prior.session !== "string" ||
        !/^[a-zA-Z0-9_.-]+$/.test(prior.session) ||
        typeof prior.H !== "string" ||
        !/^[a-f0-9]{40}$/.test(prior.H) ||
        typeof prior.B !== "string" ||
        !/^[a-f0-9]{40}$/.test(prior.B) ||
        typeof prior.contractDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(prior.contractDigest) ||
        typeof prior.reviewBlocked !== "boolean" ||
        typeof prior.mutationStarted !== "boolean" ||
        typeof prior.reason !== "string" ||
        (prior.localVerdict !== null &&
          prior.localVerdict !== "APPROVED" &&
          prior.localVerdict !== "CHANGES_REQUESTED") ||
        !Array.isArray(prior.evidence) ||
        !prior.evidence.every((value) => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return false;
          const row = object(value);
          return (
            (row.status === "passed" || row.status === "failed") &&
            typeof row.evidence === "string" &&
            row.evidence.length > 0
          );
        }) ||
        (prior.coverage !== null &&
          (() => {
            if (
              !prior.coverage ||
              typeof prior.coverage !== "object" ||
              Array.isArray(prior.coverage)
            )
              return true;
            const coverage = object(prior.coverage);
            return (
              typeof coverage.challenger !== "string" ||
              !/^[a-zA-Z0-9_.-]+$/.test(coverage.challenger) ||
              coverage.challenger === prior.session ||
              typeof coverage.output !== "string" ||
              !coverage.output ||
              coverage.omissionsClosed !== true
            );
          })()) ||
        (prior.reviewId !== null &&
          (!Number.isSafeInteger(prior.reviewId) || Number(prior.reviewId) <= 0)) ||
        !Number.isSafeInteger(prior.appId) ||
        Number(prior.appId) <= 0 ||
        (prior.mutationStarted && prior.inputDigest === null) ||
        (prior.reviewId !== null && !prior.mutationStarted) ||
        (prior.reviewBlocked && prior.status !== "BLOCKED") ||
        (prior.status === "APPROVED" &&
          prior.evidence.some((value) => object(value).status !== "passed")) ||
        (["APPROVED", "CHANGES_REQUESTED"].includes(String(prior.status)) &&
          (prior.inputDigest === null ||
            prior.reviewId === null ||
            prior.localVerdict !== prior.status ||
            prior.evidence.length === 0)) ||
        (prior.inputDigest !== null &&
          (typeof prior.inputDigest !== "string" || !/^[a-f0-9]{64}$/.test(prior.inputDigest))) ||
        !["PENDING", "BLOCKED", "APPROVED", "CHANGES_REQUESTED"].includes(String(prior.status))
      )
        throw new ReviewAppError("receipt-state-invalid");
      if (prior.legacyRecovery !== undefined) {
        receipt.legacyRecovery = await validateLegacyRecovery(
          prior.legacyRecovery,
          canonical,
          request,
          prior.supersededAttempts,
        );
      }
      receipt.supersededAttempts = prior.supersededAttempts;
      const priorFeedback =
        prior.feedback === undefined
          ? undefined
          : parseFeedback(
              prior.feedback,
              prior.status as "PENDING" | "BLOCKED" | "APPROVED" | "CHANGES_REQUESTED",
            );
      const preparedFeedback =
        prior.preparedFeedback === undefined
          ? undefined
          : parseFeedback(prior.preparedFeedback, "PENDING");
      const localFeedback =
        prior.localFeedback === undefined
          ? undefined
          : parseFeedback(prior.localFeedback, "CHANGES_REQUESTED");
      if (receipt.supersededAttempts.includes(request.attempt))
        throw new ReviewAppError("attempt-superseded");
      if (action === "recover") {
        if (
          prior.attempt !== request.attempt ||
          prior.H !== request.H ||
          prior.B !== request.B ||
          prior.session !== request.session ||
          prior.contractDigest !== request.contractDigest ||
          prior.appId !== receipt.appId ||
          prior.status !== "PENDING" ||
          prior.localVerdict !== null ||
          prior.evidence.length !== 0 ||
          prior.coverage !== null ||
          prior.reviewId !== null ||
          prior.inputDigest !== null ||
          prior.mutationStarted ||
          prior.reviewBlocked ||
          receipt.legacyRecovery?.digest !== legacySha256
        )
          throw new ReviewAppError("receipt-state-invalid");
        if (preparedFeedback && digest(preparedFeedback) !== digest(request.feedback))
          throw new ReviewAppError("attempt-conflict");
        if (!previousRaw) throw new ReviewAppError("receipt-state-invalid");
        await recoveryPreflight();
        await checkSnapshot(previousRaw);
        await announce(false);
        await checkSnapshot(previousRaw);
        return {
          ...prior,
          status: prior.status,
          reason: prior.reason,
          feedbackPublication: receipt.feedbackPublication,
        };
      }
      if (prior.attempt === request.attempt) {
        if (
          prior.H !== request.H ||
          prior.B !== request.B ||
          prior.session !== request.session ||
          prior.contractDigest !== request.contractDigest ||
          prior.appId !== receipt.appId
        )
          throw new ReviewAppError("attempt-conflict");
        if (action === "prepare") {
          if (preparedFeedback && digest(preparedFeedback) !== digest(request.feedback))
            throw new ReviewAppError("attempt-conflict");
          if (prior.status !== "PENDING" || prior.inputDigest !== null)
            return { ...receipt, ...prior };
        }
        if (action === "publish" && prior.reviewBlocked)
          throw new ReviewAppError("attempt-blocked");
        if (
          action === "publish" &&
          prior.inputDigest !== null &&
          prior.inputDigest !== receipt.inputDigest
        )
          throw new ReviewAppError("attempt-conflict");
        if (action === "block") {
          if (
            prior.reason === "review-blocked" &&
            priorFeedback &&
            digest(priorFeedback) !== digest(request.feedback)
          )
            throw new ReviewAppError("attempt-conflict");
          receipt.inputDigest = prior.inputDigest;
          receipt.localVerdict = prior.localVerdict;
          receipt.evidence = prior.evidence as Row[];
          receipt.coverage = prior.coverage as Request["coverage"];
          receipt.localFeedback =
            localFeedback ?? (priorFeedback?.kind === "defect" ? priorFeedback : undefined);
        }
        receipt.preparedFeedback =
          preparedFeedback ?? (action === "prepare" ? request.feedback : undefined);
        if (action === "publish") receipt.feedback = receipt.preparedFeedback;
        receipt.mutationStarted = prior.mutationStarted;
        receipt.reviewId = prior.reviewId === null ? null : integer(prior.reviewId);
      } else {
        if (action !== "prepare") throw new ReviewAppError("attempt-not-current");
        receipt.supersededAttempts = [...receipt.supersededAttempts, prior.attempt];
      }
    } else if (action !== "prepare" && !receipt.legacyRecovery)
      throw new ReviewAppError("attempt-not-prepared");
    ownsAttempt = action !== "recover";
    if (action === "block") {
      receipt.status = "BLOCKED";
      receipt.reason = "review-blocked";
      receipt.reviewBlocked = true;
    }
    await save();
    if (action !== "publish" || !receipt.mutationStarted) await announce();
    if (action !== "publish") return receipt;
    if (!("body" in request)) throw new ReviewAppError("invalid-request");
    const access = await app.authenticate();
    await fresh(access.actor);
    const marker = `Spur review attempt: ${request.attempt}`;
    const body = nativeReviewBody(request, request.session);
    const state = request.verdict === "APPROVED" ? "APPROVED" : "CHANGES_REQUESTED";
    const matching = (value: unknown) => {
      const review = object(value);
      return (
        object(review.user).login === access.actor &&
        review.commit_id === request.H &&
        review.body === body &&
        review.state === state
      );
    };
    // Reconcile before mutation too: rerunning a completed attempt must not duplicate its review.
    const history = await app.history(`${path}/reviews`);
    const effective = (rows: unknown[]) => effectiveNativeReview(rows, { login: access.actor });
    effective(history);
    const attemptReviews = history.filter((value) => {
      const review = object(value);
      return (
        object(review.user).login === access.actor &&
        typeof review.body === "string" &&
        review.body.includes(`\n${marker}\n`)
      );
    });
    if (attemptReviews.some((value) => !matching(value)))
      throw new ReviewAppError("attempt-conflict");
    const existing = history.filter(matching);
    let published: unknown;
    if (existing.length > 1) throw new ReviewAppError("duplicate-attempt");
    if (existing.length === 1) {
      if (effective(history)?.id !== object(existing[0]).id)
        throw new ReviewAppError("native-verdict-superseded");
      published = existing[0];
    } else {
      if (receipt.mutationStarted || receipt.reviewId !== null)
        throw new ReviewAppError("publication-uncertain");
      await fresh(access.actor);
      receipt.mutationStarted = true;
      await save();
      try {
        published = await app.request(`${path}/reviews`, "POST", {
          commit_id: request.H,
          event: state === "APPROVED" ? "APPROVE" : "REQUEST_CHANGES",
          body,
          ...(request.comments?.length
            ? {
                comments: request.comments.map((comment) => ({
                  ...comment,
                  body: `${comment.body}\n\n${footer(request.session)}`,
                })),
              }
            : {}),
        });
      } catch (error) {
        if (
          error instanceof ReviewAppError &&
          ["http-400", "http-401", "http-403", "http-404", "http-422"].includes(error.category)
        ) {
          // Nothing published: a rerun of this attempt may carry corrected comments.
          receipt.mutationStarted = false;
          receipt.inputDigest = null;
          await save();
          throw error;
        }
        if (
          !(error instanceof ReviewAppError) ||
          !["ambiguous-write", "http-500", "http-502", "http-503", "http-504"].includes(
            error.category,
          )
        )
          throw error;
        const matches = (await app.history(`${path}/reviews`)).filter(matching);
        if (matches.length !== 1) throw new ReviewAppError("publication-uncertain");
        published = matches[0];
      }
    }
    const id = integer(object(published).id);
    receipt.mutationStarted = true;
    receipt.reviewId = id;
    await save();
    const readback = await app.request(`${path}/reviews/${id}`);
    if (!matching(published) || !matching(readback) || integer(object(readback).id) !== id)
      throw new ReviewAppError("review-mismatch");
    await fresh(access.actor);
    const current = effective(await app.history(`${path}/reviews`));
    if (!current || current.id !== id || !matching(current))
      throw new ReviewAppError("native-verdict-superseded");
    await fresh(access.actor);
    receipt.status = request.verdict;
    receipt.feedback = request.verdict === "CHANGES_REQUESTED" ? request.feedback : undefined;
    await announce();
    return receipt;
  } catch (error) {
    if (!ownsAttempt) throw error;
    receipt.status = "BLOCKED";
    receipt.reason = error instanceof ReviewAppError ? error.category : "internal";
    receipt.feedback = {
      kind: "capability",
      constraint: "publication",
      reason: `Review operation unconfirmed: ${receipt.reason}`,
      check: `review-app ${action}`,
      observed: `Operation failed with ${receipt.reason}`,
      expected: "Authenticated publication and exact readback for the pinned revision",
      evidence: `Attempt ${request.attempt}; native review ${receipt.reviewId ?? "unconfirmed"}; local verdict ${receipt.localVerdict ?? "not reached"}`,
      unproven:
        "This failure does not establish a technical code defect or revoke an existing native review",
      action:
        "Restore review publication capability, verify the current revision and reconcile this attempt",
      actor: "Reviewer and repository operator",
    };
    if (action !== "publish") receipt.reviewBlocked = true;
    await save();
    try {
      await announce();
    } catch {
      /* announce retained the explicit failed publication outcome. */
    }
    return receipt;
  } finally {
    await release();
  }
}

export function registerReviewApp(program: Command): void {
  const command = program
    .command("review-app")
    .description("Authenticate reviewer Apps and publish pinned native reviews.");
  for (const action of ["prepare", "block"] as const) {
    command
      .command(action)
      .requiredOption("--app-config <file>")
      .requiredOption("--request <file>")
      .option("--json")
      .action(async (options: { appConfig: string; request: string }) => {
        const config = parseConfig(await readJson(options.appConfig));
        const request = parseAttempt(await readJson(options.request));
        const result = await transitionReview(config, request, process.env["SPUR_SESSION"], action);
        process.stdout.write(`${JSON.stringify(result)}\n`);
        if (
          (action === "prepare" && result.status !== "PENDING") ||
          (action === "block" && result.reason !== "review-blocked") ||
          result.feedbackPublication?.status !== "confirmed"
        )
          process.exitCode = 1;
      });
  }
  command
    .command("recover")
    .description("Recover a recognized legacy BLOCKED receipt as verified PENDING.")
    .requiredOption("--app-config <file>")
    .requiredOption("--request <file>")
    .requiredOption("--legacy-sha256 <digest>", "Exact SHA256 of the legacy receipt bytes")
    .option("--json")
    .action(async (options: { appConfig: string; request: string; legacySha256: string }) => {
      const result = await recoverReview(
        parseConfig(await readJson(options.appConfig)),
        parseAttempt(await readJson(options.request)),
        process.env["SPUR_SESSION"],
        options.legacySha256,
      );
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (result.status !== "PENDING" || result.feedbackPublication?.status !== "confirmed")
        process.exitCode = 1;
    });
  command
    .command("status")
    .requiredOption("--app-config <file>")
    .requiredOption("--repo <owner/name>")
    .option("--json")
    .action(async (options: { appConfig: string; repo: string }) => {
      const result = await appStatus(parseConfig(await readJson(options.appConfig)), options.repo);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (result.some((row) => row.status !== "OK")) process.exitCode = 1;
    });
  command
    .command("reply")
    .description("Reply on a thread this lane App opened and optionally resolve it.")
    .requiredOption("--app-config <file>")
    .requiredOption("--request <file>")
    .option("--json")
    .action(async (options: { appConfig: string; request: string }) => {
      const result = await replyThread(
        parseConfig(await readJson(options.appConfig)),
        await readJson(options.request),
        process.env["SPUR_SESSION"],
      );
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (result.status === "PARTIAL") process.exitCode = 1;
    });
  command
    .command("resolve")
    .description("Resolve a thread with an existing accepted verification reply.")
    .requiredOption("--app-config <file>")
    .requiredOption("--request <file>")
    .option("--json")
    .action(async (options: { appConfig: string; request: string }) => {
      const result = await resolveAcceptedThread(
        parseConfig(await readJson(options.appConfig)),
        await readJson(options.request),
        process.env["SPUR_SESSION"],
      );
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (result.status !== "RESOLVED" && result.status !== "ALREADY_RESOLVED")
        process.exitCode = 1;
    });
  command
    .command("publish")
    .requiredOption("--app-config <file>")
    .requiredOption("--request <file>")
    .option("--json")
    .action(async (options: { appConfig: string; request: string }) => {
      const result = await publishReview(
        parseConfig(await readJson(options.appConfig)),
        parseRequest(await readJson(options.request)),
        process.env["SPUR_SESSION"],
      );
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (result.status === "BLOCKED") process.exitCode = 1;
    });
}
