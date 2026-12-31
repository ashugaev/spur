import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readJson, object, integer, GitHubApp, effectiveNativeReview } from "./github-app.js";
import {
  parseManifest,
  manifestDigest,
  baselineDigest,
  type InterfaceManifest,
} from "./review-interface.js";
import { reconcileInterfaceAssessments } from "./review-interface-scope.js";
import { parseConfig } from "./review-app.js";
import { readInterfaceConsent, writeInterfaceConsent, readSession } from "./metadata.js";
import { readStateBody, isStateBody, publishConsentState } from "./review-state.js";
import { resolveWorkspaceState } from "./workspace-store.js";
import { workspaceIdOf } from "./session-desk.js";

export type ConsentDecision = "approved" | "rejected" | "revoked";
export const MAX_CONSENT_SUMMARY = 300;
/** A proposal expires this long after it is made. */
export const CONSENT_TTL_MS = 24 * 60 * 60_000;
export interface InterfaceConsent {
  version: 1;
  session: string;
  authority: string;
  repository: string;
  branch: string;
  baseBranch: string;
  projectId: string;
  manifest: InterfaceManifest;
  manifestDigest: string;
  baselineDigest: string;
  challenge: string;
  generation: number;
  expiresAt: string;
  decision: "pending" | ConsentDecision;
  decidedAt?: string;
  outbox: "pending" | "published";
  boundPr?: { number: number; headRepository: string };
  /** Agent summary shown with the request, at most 300 characters. Local only, never published. */
  summary?: string;
  /** Artifact id of the full manifest text. */
  manifestArtifact?: string;
  /** Artifact ids of images shown with the request. */
  images?: string[];
}

export type ConsentRejectReason =
  | "decided"
  | "expired"
  | "binding-mismatch"
  | "superseded"
  | "policy-unavailable"
  | "policy-changed"
  | "task-changed"
  | "retired";

/** A refused approval answer; `reason` picks the text shown to the answerer. */
export class ConsentRejectedError extends Error {
  constructor(
    readonly reason: ConsentRejectReason,
    message: string,
  ) {
    super(message);
    this.name = "ConsentRejectedError";
  }
}

export async function consentPolicy(): Promise<{ repositories: string[] }> {
  const path = process.env.SPUR_REVIEW_APP_CONFIG;
  if (!path) throw new Error("Interface approval requires SPUR_REVIEW_APP_CONFIG");
  const config = object(await readJson(path));
  if (
    !Array.isArray(config.repositories) ||
    !config.repositories.every((repo): repo is string => typeof repo === "string")
  )
    throw new Error("Invalid review repository policy");
  return { repositories: config.repositories };
}

export async function repositoryOf(worktree: string): Promise<string> {
  const { stdout } = await promisify(execFile)("git", ["remote", "get-url", "origin"], {
    cwd: worktree,
  });
  const match = stdout
    .trim()
    .match(/^(?:git@github\.com:|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  if (!match?.[1]) throw new Error("Interface approval requires a GitHub repository origin");
  return match[1];
}

export function proposeConsent(
  input: Omit<
    InterfaceConsent,
    | "version"
    | "manifestDigest"
    | "baselineDigest"
    | "challenge"
    | "generation"
    | "expiresAt"
    | "decision"
    | "outbox"
    | "authority"
  > & { authority?: string },
  previous: InterfaceConsent | null,
  now = Date.now(),
): InterfaceConsent {
  const manifest = parseManifest(input.manifest);
  if (manifest.repository !== input.repository || manifest.baseBranch !== input.baseBranch)
    throw new Error("Interface proposal repository/base mismatch");
  const authority = input.authority ?? input.session;
  if (
    previous &&
    (previous.authority !== authority ||
      previous.repository !== input.repository ||
      previous.projectId !== input.projectId)
  )
    throw new Error("Interface proposal task binding changed");
  const { boundPr: _boundPr, ...proposal } = input;
  const sameBranch = previous?.branch === input.branch && previous.baseBranch === input.baseBranch;
  return {
    ...proposal,
    authority,
    ...(sameBranch && previous.boundPr ? { boundPr: previous.boundPr } : {}),
    manifest,
    version: 1,
    manifestDigest: manifestDigest(manifest),
    baselineDigest: baselineDigest(manifest),
    challenge: randomUUID(),
    generation: (previous?.generation ?? 0) + 1,
    expiresAt: new Date(now + CONSENT_TTL_MS).toISOString(),
    decision: "pending",
    outbox: "pending",
  };
}

/** True when `previous` is a live pending request for the same manifest on the same branch. */
export function consentStillPending(
  previous: InterfaceConsent | null,
  next: Pick<InterfaceConsent, "branch" | "baseBranch" | "manifest">,
  now = Date.now(),
): previous is InterfaceConsent {
  return (
    previous?.decision === "pending" &&
    Date.parse(previous.expiresAt) > now &&
    previous.branch === next.branch &&
    previous.baseBranch === next.baseBranch &&
    previous.manifestDigest === manifestDigest(parseManifest(next.manifest))
  );
}

/** Every source answers the same way: the session and its current challenge decide. */
export function decideConsent(
  record: InterfaceConsent,
  input: {
    session: string;
    projectId: string;
    challenge: string;
    decision: ConsentDecision;
  },
  now = Date.now(),
): InterfaceConsent {
  if (record.decision !== "pending")
    throw new ConsentRejectedError("decided", "Interface approval challenge is already decided");
  if (Date.parse(record.expiresAt) <= now)
    throw new ConsentRejectedError("expired", "Interface approval challenge expired");
  if (input.session !== record.session || input.projectId !== record.projectId)
    throw new ConsentRejectedError(
      "binding-mismatch",
      "Interface approval challenge belongs to another session",
    );
  if (input.challenge !== record.challenge)
    throw new ConsentRejectedError("superseded", "Interface approval challenge was superseded");
  return {
    ...record,
    decision: input.decision,
    decidedAt: new Date(now).toISOString(),
    outbox: "pending",
  };
}

/** "<kind> <id>" per manifest surface, in manifest order. */
export function consentSurfaceNames(record: Pick<InterfaceConsent, "manifest">): string[] {
  return record.manifest.surfaces.map((surface) => `${surface.kind} ${surface.id}`);
}

/** Short approval request text: summary, surface names, manifest artifact name. */
export function presentConsentRequest(
  summary: string,
  surfaces: string[],
  manifestArtifact: string,
): string {
  return [
    summary,
    "",
    `Surfaces: ${surfaces.join(", ")}`,
    `Full manifest: session artifact ${manifestArtifact}`,
  ].join("\n");
}

/** Summary capped at MAX_CONSENT_SUMMARY characters, ellipsis on cut. */
export function consentSummary(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_CONSENT_SUMMARY
    ? `${trimmed.slice(0, MAX_CONSENT_SUMMARY - 1)}…`
    : trimmed;
}

/** Markdown approval text: bold header, one block per surface, empty clause lists omitted. */
export function presentConsent(record: InterfaceConsent): string {
  return [
    `**Interface approval** · ${record.repository} · ${record.branch} → ${record.baseBranch}`,
    ...record.manifest.surfaces.map((surface) =>
      [
        `**${surface.kind}: ${surface.id}**`,
        ...(
          [
            ["Before", surface.before],
            ["After", surface.after],
            ["Constraints", surface.constraints],
          ] as const
        )
          .filter(([, clauses]) => clauses.length > 0)
          .map(([label, clauses]) => `${label}: ${clauses.join("; ")}`),
      ].join("\n"),
    ),
  ].join("\n\n");
}

export function parseConsent(value: unknown): InterfaceConsent {
  const data = object(value);
  const manifest = parseManifest(data.manifest);
  for (const field of [
    "session",
    "authority",
    "repository",
    "branch",
    "baseBranch",
    "projectId",
    "challenge",
    "expiresAt",
  ] as const)
    if (typeof data[field] !== "string" || !data[field])
      throw new Error("Invalid interface consent record");
  if (
    data.version !== 1 ||
    !Number.isSafeInteger(data.generation) ||
    Number(data.generation) < 1 ||
    !["pending", "approved", "rejected", "revoked"].includes(String(data.decision)) ||
    !["pending", "published"].includes(String(data.outbox)) ||
    !Number.isFinite(Date.parse(String(data.expiresAt))) ||
    data.manifestDigest !== manifestDigest(manifest) ||
    data.baselineDigest !== baselineDigest(manifest) ||
    data.repository !== manifest.repository ||
    data.baseBranch !== manifest.baseBranch ||
    (data.decision !== "pending" &&
      (typeof data.decidedAt !== "string" || !Number.isFinite(Date.parse(data.decidedAt)))) ||
    (data.decision === "pending" && data.outbox === "published") ||
    (data.summary !== undefined &&
      (typeof data.summary !== "string" || data.summary.length > MAX_CONSENT_SUMMARY)) ||
    (data.manifestArtifact !== undefined &&
      (typeof data.manifestArtifact !== "string" || !data.manifestArtifact)) ||
    (data.images !== undefined &&
      (!Array.isArray(data.images) ||
        !data.images.every((id) => typeof id === "string" && id.length > 0)))
  )
    throw new Error("Invalid interface consent record");
  if (data.boundPr !== undefined) {
    const binding = object(data.boundPr);
    integer(binding.number);
    if (
      typeof binding.headRepository !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/.test(binding.headRepository)
    )
      throw new Error("Invalid interface consent PR binding");
  }
  return data as unknown as InterfaceConsent;
}

const consentPublicationTails = new Map<string, Promise<void>>();

/** Public proof is created only from a daemon-owned task binding and fresh App evidence. */
export async function reconcileInterfaceConsent(dataDir: string, sessionId: string): Promise<void> {
  const requester = readSession(dataDir, sessionId);
  if (!requester) return;
  const key = JSON.stringify([dataDir, workspaceIdOf(requester)]);
  const previous = consentPublicationTails.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => publishPendingConsent(dataDir, sessionId));
  consentPublicationTails.set(key, current);
  try {
    await current;
  } finally {
    if (consentPublicationTails.get(key) === current) consentPublicationTails.delete(key);
  }
}

async function publishPendingConsent(dataDir: string, sessionId: string): Promise<void> {
  const record = readInterfaceConsent(dataDir, sessionId);
  const storedSession = readSession(dataDir, sessionId);
  const session = storedSession
    ? { ...storedSession, pr: resolveWorkspaceState(dataDir, storedSession).pr }
    : null;
  if (
    !record ||
    record.session !== sessionId ||
    record.decision === "pending" ||
    record.outbox === "published" ||
    !session?.pr
  )
    return;
  if (
    record.authority !== workspaceIdOf(session) ||
    record.projectId !== session.project ||
    record.repository !== session.pr.repo ||
    record.branch !== session.branch
  )
    throw new Error("Interface consent PR/task mismatch");
  const configPath = process.env.SPUR_REVIEW_APP_CONFIG;
  if (!configPath) throw new Error("Interface consent publication requires App config");
  const config = parseConfig(await readJson(configPath));
  if (!config.repositories.includes(record.repository))
    throw new Error("Interface repository is not allowed");
  const code = new GitHubApp(config.code, record.repository);
  const browser = new GitHubApp(config.browser, record.repository);
  const codeIdentity = await code.authenticate();
  const browserIdentity = record.decision === "approved" ? await browser.authenticate() : null;
  if (codeIdentity.actor === browserIdentity?.actor)
    throw new Error("Interface review Apps must be distinct");
  const prNumber = session.pr.number;
  const pullPath = `/repos/${record.repository}/pulls/${prNumber}`;
  const pull = object(await code.request(pullPath));
  const head = object(pull.head);
  const base = object(pull.base);
  const headRepository = object(head.repo).full_name;
  if (
    pull.state !== "open" ||
    head.ref !== record.branch ||
    base.ref !== record.baseBranch ||
    object(base.repo).full_name !== record.repository ||
    typeof headRepository !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(headRepository)
  )
    throw new Error("Interface consent PR branch/repository mismatch");
  if (
    record.boundPr &&
    (record.boundPr.number !== prNumber || record.boundPr.headRepository !== headRepository)
  )
    throw new Error("Interface consent is already bound to another PR");
  if (!record.boundPr) {
    const unbound = readInterfaceConsent(dataDir, sessionId);
    if (
      !unbound ||
      unbound.challenge !== record.challenge ||
      unbound.generation !== record.generation ||
      unbound.decision !== record.decision
    )
      throw new Error("Interface consent superseded before binding");
    writeInterfaceConsent(dataDir, {
      ...unbound,
      boundPr: { number: prNumber, headRepository },
    });
  }
  if (browserIdentity) {
    const comments = (
      await code.history(`/repos/${record.repository}/issues/${prNumber}/comments`)
    ).map(object);
    const reviews = (await code.history(`${pullPath}/reviews`)).map(object);
    const assessmentFor = (lane: "code" | "browser", actor: string) => {
      const comment = comments
        .filter(
          (row) =>
            object(row.user).login === actor &&
            typeof row.body === "string" &&
            isStateBody(row.body),
        )
        .sort((a, b) => integer(b.id) - integer(a.id))[0];
      if (!comment || typeof comment.body !== "string")
        throw new Error("Interface lane attestation missing");
      const state = readStateBody(comment.body);
      const review = effectiveNativeReview(reviews, { login: actor });
      if (
        state.lane !== lane ||
        state.repo !== record.repository ||
        state.pr !== prNumber ||
        state.H !== head.sha ||
        state.B !== base.sha ||
        state.status !== "APPROVED" ||
        !state.assessment ||
        !review ||
        review.id !== state.reviewId ||
        review.state !== "APPROVED" ||
        review.commit_id !== head.sha
      )
        throw new Error("Interface current native/semantic attestation mismatch");
      return state.assessment;
    };
    const reconciled = reconcileInterfaceAssessments(
      assessmentFor("code", codeIdentity.actor),
      assessmentFor("browser", browserIdentity.actor),
    );
    if (
      reconciled.status !== "required" ||
      manifestDigest(reconciled.manifest) !== record.manifestDigest ||
      baselineDigest(reconciled.manifest) !== record.baselineDigest
    )
      throw new Error("Interface consent does not match current required lane scope");
  }
  const current = readInterfaceConsent(dataDir, sessionId);
  if (
    !current ||
    current.challenge !== record.challenge ||
    current.generation !== record.generation ||
    current.decision !== record.decision
  )
    throw new Error("Interface consent superseded");
  const fresh = object(await code.request(pullPath));
  if (object(fresh.head).sha !== head.sha || object(fresh.base).sha !== base.sha)
    throw new Error("Interface PR moved");
  await publishConsentState(
    code,
    {
      version: 1,
      repo: record.repository,
      pr: prNumber,
      task: record.authority,
      branch: record.branch,
      baseBranch: record.baseBranch,
      manifestDigest: record.manifestDigest,
      baselineDigest: record.baselineDigest,
      challenge: record.challenge,
      decision: record.decision,
      generation: record.generation,
    },
    record.session,
  );
  const settled = readInterfaceConsent(dataDir, sessionId);
  if (
    !settled ||
    settled.challenge !== record.challenge ||
    settled.generation !== record.generation ||
    settled.decision !== record.decision
  )
    throw new Error("Interface consent superseded during publication");
  writeInterfaceConsent(dataDir, { ...settled, outbox: "published" });
}
