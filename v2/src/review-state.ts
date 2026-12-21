import { createHash } from "node:crypto";
import { integer, object, string, ReviewAppError, type GitHubApp } from "./github-app.js";
import { digest, parseAssessment, type InterfaceAssessment } from "./review-interface.js";

export const stateMarker = "Spur review state v1\n";
const BODY_LIMIT = 256 * 1024;
const RESERVED = /(?:^|\n)(?:<!--[ \t]*)?Spur (?:review state|interface consent) v/g;
function recognizesBody(body: string, marker: string): boolean {
  const prefix = marker.slice(0, marker.indexOf("v1")) + "v";
  return (
    body.startsWith(prefix) || new RegExp(`(?:^|\\n)[\\t ]*<!--[\\t\\r\\n ]*${prefix}`).test(body)
  );
}
export function isStateBody(body: string): boolean {
  return recognizesBody(body, stateMarker);
}
export function isLaneStateV1Body(body: string): boolean {
  return body.startsWith(stateMarker) || body.includes(`\n\n<!-- ${stateMarker}`);
}
export function isConsentBody(body: string): boolean {
  return recognizesBody(body, consentMarker);
}
function envelopeBody(
  summary: string,
  marker: string,
  payload: LaneState | LaneAssessmentCorrection | ConsentState,
  session: string,
): string {
  const json = JSON.stringify(payload).replace(
    /[<>&]/g,
    (character) => ({ "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" })[character] ?? character,
  );
  const footer = session.replace(
    /[<>&]/g,
    (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[character] ?? character,
  );
  const body = `${summary}\n\n<!-- ${marker}${json}\n-->\n\nWritten by Spur · ${footer}`;
  if (Buffer.byteLength(body, "utf8") > BODY_LIMIT || /[\r\n]/.test(session))
    throw new ReviewAppError("invalid-state-envelope");
  return body;
}
function envelopePayload(body: string, marker: string): unknown {
  if (Buffer.byteLength(body, "utf8") > BODY_LIMIT || [...body.matchAll(RESERVED)].length !== 1)
    throw new ReviewAppError("invalid-state-envelope");
  let json: string;
  if (body.startsWith(marker)) {
    const [payload, ...tail] = body.slice(marker.length).split("\n");
    if (tail.length > 0 && !/^\nWritten by Spur · [^\r\n]+$/.test(tail.join("\n")))
      throw new ReviewAppError("invalid-state-envelope");
    json = payload ?? "";
  } else {
    const start = body.indexOf(`\n\n<!-- ${marker}`);
    const end = body.indexOf("\n-->\n\nWritten by Spur · ");
    const footer = body.slice(end + "\n-->\n\nWritten by Spur · ".length);
    if (
      start <= 0 ||
      body.slice(0, start).includes("\n") ||
      /<!--|-->/.test(body.slice(0, start)) ||
      end < start ||
      !footer ||
      /[\r\n]|<!--|-->/.test(footer)
    )
      throw new ReviewAppError("invalid-state-envelope");
    json = body.slice(start + `\n\n<!-- ${marker}`.length, end);
    if (/[\r\n<>&]/.test(json)) throw new ReviewAppError("invalid-state-envelope");
  }
  try {
    return JSON.parse(json) as unknown;
  } catch {
    throw new ReviewAppError("invalid-state-envelope");
  }
}
interface FeedbackFields {
  reason: string;
  check: string;
  observed: string;
  expected: string;
  evidence: string;
  action: string;
  actor: string;
}
export type ReviewFeedback = FeedbackFields &
  (
    | { kind: "plan" }
    | { kind: "defect" }
    | {
        kind: "capability";
        constraint: "access" | "credentials" | "environment" | "evidence" | "publication";
        unproven: string;
      }
  );
export function parseFeedback(value: unknown, status: LaneState["status"]): ReviewFeedback {
  const data = object(value);
  const kind = status === "PENDING" ? "plan" : status === "BLOCKED" ? "capability" : "defect";
  if (status === "APPROVED" || data.kind !== kind)
    throw new ReviewAppError("invalid-review-feedback");
  const text = (value: unknown) => {
    if (typeof value !== "string" || !value.replace(/[\0-\x20\x7f]+/g, " ").trim())
      throw new ReviewAppError("invalid-review-feedback");
    return value.trim();
  };
  const fields: FeedbackFields = {
    reason: text(data.reason),
    check: text(data.check),
    observed: text(data.observed),
    expected: text(data.expected),
    evidence: text(data.evidence),
    action: text(data.action),
    actor: text(data.actor),
  };
  if (Buffer.byteLength(JSON.stringify(fields), "utf8") > BODY_LIMIT / 16)
    throw new ReviewAppError("invalid-review-feedback");
  if (kind !== "capability") return { kind, ...fields };
  if (
    !["access", "credentials", "environment", "evidence", "publication"].includes(
      String(data.constraint),
    )
  )
    throw new ReviewAppError("invalid-review-feedback");
  const capability: ReviewFeedback = {
    kind,
    ...fields,
    constraint: data.constraint as
      | "access"
      | "credentials"
      | "environment"
      | "evidence"
      | "publication",
    unproven: text(data.unproven),
  };
  if (Buffer.byteLength(JSON.stringify(capability), "utf8") > BODY_LIMIT / 16)
    throw new ReviewAppError("invalid-review-feedback");
  return capability;
}
export function feedbackSummary(feedback: ReviewFeedback): string {
  const visible = (value: string) =>
    value
      .replace(/[\0-\x20\x7f]+/g, " ")
      .replace(/[<>&\\`*_[\]~|!]/g, (character) => `&#${character.charCodeAt(0)};`);
  const fields: [string, string][] = [
    ["Reason", feedback.reason],
    ["Check", feedback.check],
    ["Observed", feedback.observed],
    ["Expected", feedback.expected],
    ["Evidence", feedback.evidence],
    ["Next action", feedback.action],
    ["Actor", feedback.actor],
  ];
  if (feedback.kind === "capability")
    fields.push(["Constraint", feedback.constraint], ["Unproven", feedback.unproven]);
  return fields.map(([label, value]) => `${label}: ${visible(value)}`).join("; ");
}
export interface LaneState {
  version: 1;
  lane: "code" | "browser";
  repo: string;
  pr: number;
  session: string;
  attempt: string;
  H: string;
  B: string;
  status: "PENDING" | "BLOCKED" | "APPROVED" | "CHANGES_REQUESTED";
  evidenceDigest: string;
  reviewId: number | null;
  assessment: InterfaceAssessment | null;
  feedback?: ReviewFeedback;
}
export function parseLaneState(value: unknown): LaneState {
  const data = object(value);
  if (
    data.version !== 1 ||
    (data.lane !== "code" && data.lane !== "browser") ||
    !["PENDING", "BLOCKED", "APPROVED", "CHANGES_REQUESTED"].includes(String(data.status))
  )
    throw new ReviewAppError("invalid-lane-state");
  for (const key of ["H", "B"] as const)
    if (!/^[a-f0-9]{40}$/.test(string(data[key]))) throw new ReviewAppError("invalid-lane-state");
  if (!/^[a-f0-9]{64}$/.test(string(data.evidenceDigest)))
    throw new ReviewAppError("invalid-lane-state");
  const reviewId = data.reviewId === null ? null : integer(data.reviewId);
  const assessment = data.assessment === null ? null : parseAssessment(data.assessment);
  if (
    ["APPROVED", "CHANGES_REQUESTED"].includes(String(data.status)) &&
    (reviewId === null || assessment === null)
  )
    throw new ReviewAppError("invalid-lane-state");
  return {
    version: 1,
    lane: data.lane,
    repo: string(data.repo),
    pr: integer(data.pr),
    session: string(data.session),
    attempt: string(data.attempt),
    H: string(data.H),
    B: string(data.B),
    status: data.status as LaneState["status"],
    evidenceDigest: string(data.evidenceDigest),
    reviewId,
    assessment,
    ...(data.feedback === undefined
      ? {}
      : { feedback: parseFeedback(data.feedback, data.status as LaneState["status"]) }),
  };
}
export function stateBody(state: LaneState): string {
  const value = parseLaneState(state);
  const status = value.status.toLowerCase().replaceAll("_", " ");
  const detail =
    value.status === "APPROVED"
      ? ""
      : ` — ${feedbackSummary(parseFeedback(value.feedback, value.status))}`;
  return envelopeBody(
    `${value.lane === "code" ? "Code" : "Browser"} review: ${status}${detail}.`,
    stateMarker,
    value,
    value.session,
  );
}
export function readStateBody(body: string): LaneState {
  try {
    return parseLaneState(envelopePayload(body, stateMarker));
  } catch {
    throw new ReviewAppError("invalid-lane-state");
  }
}

export const assessmentCorrectionMarker = "Spur review state v2\n";
type LaneAttempt = Pick<LaneState, "repo" | "pr" | "lane" | "session" | "attempt" | "H" | "B">;

interface LaneReviewBinding extends LaneAttempt {
  appId: number;
  actor: string;
  reviewId: number;
  verdict: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED" | "COMMENTED" | "PENDING";
  contractDigest: string;
  evidenceDigest: string;
}

export interface CurrentLaneAssessmentBinding extends LaneReviewBinding {
  baseBranch: string;
  changedPaths: readonly string[];
}

interface HistoricalLaneApproval extends LaneReviewBinding {
  verdict: "APPROVED";
}

export interface LaneAssessmentCorrection extends HistoricalLaneApproval {
  version: 2;
  kind: "assessment-correction";
  originalCommentId: number;
  originalBodyDigest: string;
  oldAssessmentDigest: string;
  assessment: InterfaceAssessment;
  correctionDigest: string;
}

function assessmentCorrectionPayload(
  value: unknown,
): Omit<LaneAssessmentCorrection, "correctionDigest"> {
  const data = object(value);
  if (
    data.version !== 2 ||
    data.kind !== "assessment-correction" ||
    (data.lane !== "code" && data.lane !== "browser") ||
    data.verdict !== "APPROVED"
  )
    throw new ReviewAppError("invalid-assessment-correction");
  const hash = (value: unknown, size: 40 | 64) => {
    const parsed = string(value);
    if (parsed.length !== size || !/^[a-f0-9]+$/.test(parsed))
      throw new ReviewAppError("invalid-assessment-correction");
    return parsed;
  };
  return {
    version: 2,
    kind: "assessment-correction",
    repo: string(data.repo),
    pr: integer(data.pr),
    lane: data.lane,
    session: string(data.session),
    attempt: string(data.attempt),
    H: hash(data.H, 40),
    B: hash(data.B, 40),
    appId: integer(data.appId),
    actor: string(data.actor),
    reviewId: integer(data.reviewId),
    verdict: data.verdict,
    contractDigest: hash(data.contractDigest, 64),
    evidenceDigest: hash(data.evidenceDigest, 64),
    originalCommentId: integer(data.originalCommentId),
    originalBodyDigest: hash(data.originalBodyDigest, 64),
    oldAssessmentDigest: hash(data.oldAssessmentDigest, 64),
    assessment: parseAssessment(data.assessment),
  };
}

function assessmentCorrectionDigest(
  payload: Omit<LaneAssessmentCorrection, "correctionDigest">,
): string {
  return digest(["Spur review assessment correction v2", payload]);
}

function parseAssessmentCorrection(value: unknown): LaneAssessmentCorrection {
  const data = object(value);
  const payload = assessmentCorrectionPayload(data);
  const correctionDigest = string(data.correctionDigest);
  const parsed = { ...payload, correctionDigest };
  if (
    Object.keys(data).length !== Object.keys(parsed).length ||
    Object.keys(data).some((key) => !Object.hasOwn(parsed, key)) ||
    payload.assessment.status !== "required" ||
    payload.assessment.manifest.repository !== payload.repo ||
    correctionDigest !== assessmentCorrectionDigest(payload)
  )
    throw new ReviewAppError("invalid-assessment-correction");
  return parsed;
}

export function assessmentCorrectionBody(
  correction: Omit<LaneAssessmentCorrection, "version" | "kind" | "correctionDigest">,
): string {
  const payload = assessmentCorrectionPayload({
    ...correction,
    version: 2,
    kind: "assessment-correction",
  });
  const value = parseAssessmentCorrection({
    ...payload,
    correctionDigest: assessmentCorrectionDigest(payload),
  });
  return envelopeBody(
    `${value.lane === "code" ? "Code" : "Browser"} interface assessment corrected.`,
    assessmentCorrectionMarker,
    value,
    value.session,
  );
}

export function readAssessmentCorrectionBody(body: string): LaneAssessmentCorrection {
  try {
    return parseAssessmentCorrection(envelopePayload(body, assessmentCorrectionMarker));
  } catch {
    throw new ReviewAppError("invalid-assessment-correction");
  }
}

interface AuthenticatedLaneComment {
  id: number;
  body: string;
  appId: number;
  actor: string;
}

interface KnownAssessmentCorrection {
  id: number;
  bodyDigest: string;
}

export type LaneAssessmentHistory =
  | { status: "incomplete" | "unstable" }
  | {
      status: "complete-stable";
      comments: readonly AuthenticatedLaneComment[];
      historicalApprovals: readonly HistoricalLaneApproval[];
      /** Durable continuity from the caller. Empty only with proven initial coverage. */
      knownCorrections: readonly KnownAssessmentCorrection[];
    };

type OriginalLaneComment = AuthenticatedLaneComment & { state: LaneState };

export interface ResolvedLaneAssessment {
  original: { id: number; bodyDigest: string; state: LaneState };
  assessment: InterfaceAssessment;
  correction: { id: number; digest: string } | null;
  hasCorrectionHistory: boolean;
  observedCorrections: KnownAssessmentCorrection[];
}

function sameLaneAttempt(a: LaneAttempt, b: LaneAttempt): boolean {
  return (
    a.repo === b.repo &&
    a.pr === b.pr &&
    a.lane === b.lane &&
    a.session === b.session &&
    a.attempt === b.attempt &&
    a.H === b.H &&
    a.B === b.B
  );
}

function sameLaneReview(a: LaneReviewBinding, b: LaneReviewBinding): boolean {
  return (
    sameLaneAttempt(a, b) &&
    a.appId === b.appId &&
    a.actor === b.actor &&
    a.reviewId === b.reviewId &&
    a.verdict === b.verdict &&
    a.contractDigest === b.contractDigest &&
    a.evidenceDigest === b.evidenceDigest
  );
}

function originalMatchesReview(state: LaneState, review: LaneReviewBinding): boolean {
  return (
    sameLaneAttempt(state, review) &&
    state.status === "APPROVED" &&
    review.verdict === "APPROVED" &&
    state.reviewId === review.reviewId &&
    state.evidenceDigest === review.evidenceDigest
  );
}

function commentBodyDigest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

// This reader only evaluates supplied history. The caller establishes complete,
// stable collection and supplies authenticated App and effective native evidence.
export function resolveLaneAssessment(
  binding: CurrentLaneAssessmentBinding,
  history: LaneAssessmentHistory,
): ResolvedLaneAssessment {
  if (history.status !== "complete-stable")
    throw new ReviewAppError("lane-assessment-history-unverified");
  if (binding.verdict !== "APPROVED") throw new ReviewAppError("stale-lane-assessment");
  const inScope = (attempt: LaneAttempt) =>
    attempt.repo === binding.repo && attempt.pr === binding.pr && attempt.lane === binding.lane;
  if (
    history.historicalApprovals.some(
      (review) =>
        inScope(review) && (review.appId !== binding.appId || review.actor !== binding.actor),
    )
  )
    throw new ReviewAppError("lane-assessment-author-mismatch");

  const seen = new Map<number, AuthenticatedLaneComment>();
  const originals = new Map<number, OriginalLaneComment>();
  const attempts = new Map<string, OriginalLaneComment[]>();
  const corrections: {
    id: number;
    body: string;
    previousOriginalId: number | undefined;
    correction: LaneAssessmentCorrection;
  }[] = [];
  let latest: OriginalLaneComment | undefined;
  for (const row of [...history.comments].sort((a, b) => a.id - b.id)) {
    integer(row.id);
    const previous = seen.get(row.id);
    if (previous) {
      if (
        previous.appId !== row.appId ||
        previous.actor !== row.actor ||
        previous.body !== row.body
      )
        throw new ReviewAppError("lane-assessment-history-conflict");
      continue;
    }
    seen.set(row.id, row);
    if (!isStateBody(row.body) && !/(?:^|\n)[\t ]*Spur review state v/.test(row.body)) continue;
    if (row.appId !== binding.appId && row.actor !== binding.actor) continue;
    if (row.appId !== binding.appId || row.actor !== binding.actor)
      throw new ReviewAppError("lane-assessment-author-mismatch");
    const legacy = isLaneStateV1Body(row.body);
    const state = legacy ? readStateBody(row.body) : readAssessmentCorrectionBody(row.body);
    if (!inScope(state)) throw new ReviewAppError("lane-assessment-scope-mismatch");
    if (state.version === 1) {
      const original = { ...row, state };
      originals.set(row.id, original);
      const siblings = attempts.get(state.attempt);
      if (siblings) siblings.push(original);
      else attempts.set(state.attempt, [original]);
      latest = original;
    } else {
      if (state.appId !== row.appId || state.actor !== row.actor)
        throw new ReviewAppError("lane-assessment-author-mismatch");
      corrections.push({
        id: row.id,
        body: row.body,
        previousOriginalId: latest?.id,
        correction: state,
      });
    }
  }

  const corrected = new Map<
    string,
    { original: OriginalLaneComment; correction: LaneAssessmentCorrection; id: number }
  >();
  const observed = new Map<number, string>();
  for (const { id, body, previousOriginalId, correction } of corrections) {
    const key = correction.attempt;
    if (corrected.has(key)) throw new ReviewAppError("lane-assessment-correction-conflict");
    const original = originals.get(correction.originalCommentId);
    const oldAssessment = original?.state.assessment;
    if (
      !original ||
      original.id !== previousOriginalId ||
      !originalMatchesReview(original.state, correction) ||
      oldAssessment?.status !== "required" ||
      oldAssessment.manifest.repository !== correction.repo ||
      oldAssessment.manifest.baseBranch !== correction.assessment.manifest.baseBranch ||
      commentBodyDigest(original.body) !== correction.originalBodyDigest ||
      digest(oldAssessment) !== correction.oldAssessmentDigest
    )
      throw new ReviewAppError("lane-assessment-original-mismatch");
    const previousApprovals = history.historicalApprovals.filter(
      (review) => review.reviewId === correction.reviewId,
    );
    if (
      (!sameLaneReview(correction, binding) && previousApprovals.length === 0) ||
      previousApprovals.some((review) => !sameLaneReview(correction, review))
    )
      throw new ReviewAppError("stale-lane-assessment");
    for (const other of attempts.get(key) ?? []) {
      if (other.id === original.id) continue;
      if (
        other.id > original.id ||
        other.state.status !== "PENDING" ||
        !sameLaneAttempt(other.state, correction)
      )
        throw new ReviewAppError("lane-assessment-correction-conflict");
    }
    corrected.set(key, { original, correction, id });
    observed.set(id, commentBodyDigest(body));
  }
  for (const known of history.knownCorrections) {
    if (!observed.has(known.id) || observed.get(known.id) !== known.bodyDigest)
      throw new ReviewAppError("lane-assessment-history-unverified");
  }

  const current = corrected.get(binding.attempt);
  const original = current?.original ?? latest;
  if (!original || !originalMatchesReview(original.state, binding))
    throw new ReviewAppError("stale-lane-assessment");
  if (current) {
    if (!sameLaneReview(current.correction, binding))
      throw new ReviewAppError("stale-lane-assessment");
    if (latest?.id !== original.id) throw new ReviewAppError("lane-assessment-correction-conflict");
  }
  const assessment = current?.correction.assessment ?? original.state.assessment;
  if (
    !assessment ||
    assessment.manifest.repository !== binding.repo ||
    assessment.manifest.baseBranch !== binding.baseBranch
  )
    throw new ReviewAppError("lane-assessment-scope-mismatch");
  if (current) {
    // Superseded corrections establish continuity only. Current changed paths
    // qualify the selected replacement, never an assessment from history.
    const paths = new Set(binding.changedPaths);
    if (
      paths.size !== binding.changedPaths.length ||
      assessment.dispositions.length !== paths.size ||
      assessment.dispositions.some(({ path }) => !paths.has(path))
    )
      throw new ReviewAppError("lane-assessment-coverage-mismatch");
  }
  return {
    original: {
      id: original.id,
      bodyDigest: commentBodyDigest(original.body),
      state: original.state,
    },
    assessment,
    correction: current ? { id: current.id, digest: current.correction.correctionDigest } : null,
    hasCorrectionHistory: corrected.size > 0,
    observedCorrections: [...observed].map(([id, bodyDigest]) => ({ id, bodyDigest })),
  };
}

export async function publishLaneState(app: GitHubApp, state: LaneState): Promise<void> {
  const body = stateBody(state);
  const access = await app.authenticate();
  const path = `/repos/${state.repo}/issues/${state.pr}/comments`;
  const fresh = async () => {
    if (state.status === "BLOCKED") return;
    const pr = object(await app.request(`/repos/${state.repo}/pulls/${state.pr}`));
    if (pr.state !== "open" || object(pr.head).sha !== state.H || object(pr.base).sha !== state.B)
      throw new ReviewAppError("revision-changed");
  };
  await fresh();
  const exact = (value: unknown) => {
    const row = object(value);
    return row.body === body && object(row.user).login === access.actor;
  };
  const rows = await app.history(path);
  const latest = rows
    .map(object)
    .filter(
      (row) =>
        object(row.user).login === access.actor &&
        typeof row.body === "string" &&
        isStateBody(row.body),
    )
    .filter(({ body }) => {
      const text = string(body);
      if (isLaneStateV1Body(text)) return true;
      readAssessmentCorrectionBody(text);
      return false;
    })
    .sort((a, b) => integer(b.id) - integer(a.id))[0];
  if (latest && exact(latest)) return;
  const result = object(await app.request(path, "POST", { body }));
  const readback = await app.request(`/repos/${state.repo}/issues/comments/${integer(result.id)}`);
  if (!exact(result) || !exact(readback)) throw new ReviewAppError("state-publication-mismatch");
  await fresh();
}
export const consentMarker = "Spur interface consent v1\n";
export function consentBody(value: ConsentState, session = value.task): string {
  const state = parseConsentState(value);
  return envelopeBody(`Interface approval: ${state.decision}.`, consentMarker, state, session);
}
export function readConsentBody(body: string): ConsentState {
  try {
    return parseConsentState(envelopePayload(body, consentMarker));
  } catch {
    throw new ReviewAppError("invalid-consent-state");
  }
}
export interface ConsentState {
  version: 1;
  repo: string;
  pr: number;
  task: string;
  branch: string;
  baseBranch: string;
  manifestDigest: string;
  baselineDigest: string;
  challenge: string;
  decision: "approved" | "rejected" | "revoked";
  generation: number;
}
type ConsentScope = Pick<
  ConsentState,
  "repo" | "pr" | "branch" | "baseBranch" | "manifestDigest" | "baselineDigest"
>;
export function sameConsentScope(a: ConsentScope, b: ConsentScope): boolean {
  return (
    a.repo === b.repo &&
    a.pr === b.pr &&
    a.branch === b.branch &&
    a.baseBranch === b.baseBranch &&
    a.manifestDigest === b.manifestDigest &&
    a.baselineDigest === b.baselineDigest
  );
}
export function resolveConsentGeneration(
  states: readonly ConsentState[],
  scope: ConsentScope,
  task: string,
): ConsentState | null {
  const eligible = states.filter((state) => state.task === task && sameConsentScope(state, scope));
  const generation = eligible.reduce((maximum, state) => Math.max(maximum, state.generation), 0);
  const latest = eligible.filter((state) => state.generation === generation);
  const selected = latest[0];
  if (
    selected &&
    latest.some(
      (state) => state.challenge !== selected.challenge || state.decision !== selected.decision,
    )
  )
    throw new ReviewAppError("consent-conflict");
  return selected ?? null;
}
export function parseConsentState(value: unknown): ConsentState {
  const data = object(value);
  if (data.version !== 1 || !["approved", "rejected", "revoked"].includes(String(data.decision)))
    throw new ReviewAppError("invalid-consent-state");
  for (const key of ["manifestDigest", "baselineDigest"])
    if (!/^[a-f0-9]{64}$/.test(string(data[key])))
      throw new ReviewAppError("invalid-consent-state");
  return {
    version: 1,
    repo: string(data.repo),
    pr: integer(data.pr),
    task: string(data.task),
    branch: string(data.branch),
    baseBranch: string(data.baseBranch),
    manifestDigest: string(data.manifestDigest),
    baselineDigest: string(data.baselineDigest),
    challenge: string(data.challenge),
    decision: data.decision as ConsentState["decision"],
    generation: integer(data.generation),
  };
}
export async function publishConsentState(
  app: GitHubApp,
  value: ConsentState,
  session = value.task,
  qualify?: () => Promise<void>,
): Promise<void> {
  const state = parseConsentState(value);
  const body = consentBody(state, session);
  const access = await app.authenticate();
  const exact = (value: unknown) => {
    const row = object(value);
    return row.body === body && object(row.user).login === access.actor;
  };
  const path = `/repos/${state.repo}/issues/${state.pr}/comments`;
  const history = (await app.history(path))
    .map(object)
    .filter(
      (row) =>
        object(row.user).login === access.actor &&
        typeof row.body === "string" &&
        isConsentBody(row.body),
    )
    .map((row) => {
      try {
        return {
          row,
          state: readConsentBody(string(row.body)),
        };
      } catch {
        throw new ReviewAppError("invalid-consent-state");
      }
    })
    .filter((current) => sameConsentScope(current.state, state));
  for (const { state: current } of history) {
    if (current.task !== state.task && state.decision === "approved")
      throw new ReviewAppError("consent-authority-handoff-required");
  }
  const current = resolveConsentGeneration(
    [...history.map((entry) => entry.state), state],
    state,
    state.task,
  );
  if (current && current.generation > state.generation)
    throw new ReviewAppError("consent-superseded");
  const previous = history.sort((a, b) => integer(b.row.id) - integer(a.row.id))[0]?.row;
  await qualify?.();
  if (previous && exact(previous)) return;
  const result = object(await app.request(path, "POST", { body }));
  const readback = await app.request(`/repos/${state.repo}/issues/comments/${integer(result.id)}`);
  if (!exact(result) || !exact(readback)) throw new ReviewAppError("state-publication-mismatch");
}
