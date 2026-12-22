import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  effectiveNativeReview,
  GitHubHttpError,
  integer,
  object,
  ReviewAppError,
  string,
  type AppAccess,
  type GitHubApp,
} from "./github-app.js";
import { digest, type InterfaceAssessment } from "./review-interface.js";
import { acquireReviewReceiptLock } from "./review-receipt-lock.js";
import {
  assessmentCorrectionBody,
  isLaneStateV1Body,
  isStateBody,
  readAssessmentCorrectionBody,
  readStateBody,
  resolveLaneAssessment,
  type CurrentLaneAssessmentBinding,
  type LaneAssessmentCorrection,
  type LaneState,
} from "./review-state.js";

type Lane = LaneState["lane"];
interface Scope {
  repo: string;
  pr: number;
  lane: Lane;
  H: string;
  B: string;
}
export interface AssessmentAttempt extends Scope {
  session: string;
  attempt: string;
  contractDigest: string;
  receipt: string;
  assessment: InterfaceAssessment;
  original: {
    nativeBody: string;
    assessmentDigest: string;
    inputDigest: (canonical: string) => string;
  };
}

function expand(path: string): string {
  return resolve(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
}

function bodyDigest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

async function canonicalDirectory(
  root: string,
  scope: Pick<Scope, "repo" | "pr">,
): Promise<string> {
  const directory = join(await realpath(expand(root)), scope.repo.toLowerCase(), String(scope.pr));
  if ((await realpath(directory)) !== directory)
    throw new ReviewAppError("assessment-receipt-path-mismatch");
  return directory;
}

async function withLaneLocks<T>(
  directory: string,
  lanes: readonly Lane[],
  action: () => Promise<T>,
  options?: { requireRebootCustody: true },
) {
  const acquired: (() => void)[] = [];
  try {
    for (const lane of lanes) {
      acquired.push(await acquireReviewReceiptLock(join(directory, `${lane}.json.lock`), options));
    }
    return await action();
  } finally {
    await Promise.all(acquired.reverse().map((release) => Promise.resolve().then(release)));
  }
}

export async function withConsentAssessmentLocks<T>(
  root: string,
  scope: Pick<Scope, "repo" | "pr">,
  action: () => Promise<T>,
): Promise<T> {
  return withLaneLocks(await canonicalDirectory(root, scope), ["code", "browser"], action);
}

async function readRecord(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new ReviewAppError("invalid-assessment-journal");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function exclusiveRecord(file: string, contents: string): Promise<boolean> {
  const directory = dirname(file);
  const stage = await mkdtemp(join(directory, ".assessment-"));
  try {
    const temp = join(stage, "record");
    await writeFile(temp, contents, { mode: 0o600, flag: "wx", flush: true });
    try {
      await link(temp, file);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
      throw error;
    }
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    return true;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function journalFile(directory: string, lane: Lane, attempt: string): string {
  if (!/^[\w.-]+$/.test(attempt)) throw new ReviewAppError("invalid-assessment-journal");
  return join(directory, `${lane}-assessment-${attempt}.json`);
}

const assessmentRejections = [400, 401, 403, 404, 410, 422] as const;
type AssessmentRejection = (typeof assessmentRejections)[number];
type NoWrite = { status: "ABORTED" } | { status: "REJECTED"; httpStatus: AssessmentRejection };

function isAssessmentRejection(status: number): status is AssessmentRejection {
  return assessmentRejections.some((rejection) => rejection === status);
}

function noWriteRecord(file: string, correctionDigest: string, outcome: NoWrite) {
  return outcome.status === "ABORTED"
    ? { path: `${file}.aborted`, value: correctionDigest }
    : { path: `${file}.rejected`, value: `${correctionDigest}:${outcome.httpStatus}` };
}

async function readNoWrite(
  names: readonly string[],
  name: string,
  file: string,
  correctionDigest: string,
  confirmedId: number | undefined,
): Promise<NoWrite | null> {
  const aborted = names.includes(`${name}.aborted`);
  const rejected = names.includes(`${name}.rejected`);
  if (!aborted && !rejected) return null;
  if ((aborted && rejected) || confirmedId !== undefined)
    throw new ReviewAppError("invalid-assessment-journal");
  if (aborted) {
    if ((await readRecord(`${file}.aborted`)) !== correctionDigest)
      throw new ReviewAppError("invalid-assessment-journal");
    return { status: "ABORTED" };
  }
  const value = await readRecord(`${file}.rejected`);
  const httpStatus = Number(value.split(":")[1]);
  if (!isAssessmentRejection(httpStatus) || value !== `${correctionDigest}:${httpStatus}`)
    throw new ReviewAppError("invalid-assessment-journal");
  return { status: "REJECTED", httpStatus };
}

interface Journal {
  file: string;
  body: string;
  correction: LaneAssessmentCorrection;
  confirmedId: number | undefined;
  noWrite: NoWrite | null;
}

async function readJournals(directory: string, scope: Scope): Promise<Journal[]> {
  const prefix = `${scope.lane}-assessment-`;
  const names = (await readdir(directory)).filter((name) => name.startsWith(prefix)).sort();
  const journals = await Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map(async (name): Promise<Journal> => {
        const file = join(directory, name);
        const body = await readRecord(file);
        const correction = readAssessmentCorrectionBody(body);
        if (
          correction.repo !== scope.repo ||
          correction.pr !== scope.pr ||
          correction.lane !== scope.lane ||
          file !== journalFile(directory, scope.lane, correction.attempt)
        )
          throw new ReviewAppError("invalid-assessment-journal");
        let confirmedId: number | undefined;
        if (names.includes(`${name}.confirmed`))
          confirmedId = integer(JSON.parse(await readRecord(`${file}.confirmed`)) as unknown);
        const noWrite = await readNoWrite(
          names,
          name,
          file,
          correction.correctionDigest,
          confirmedId,
        );
        return { file, body, correction, confirmedId, noWrite };
      }),
  );
  if (
    names.length !==
    journals.length + journals.filter((row) => row.confirmedId !== undefined || row.noWrite).length
  )
    throw new ReviewAppError("invalid-assessment-journal");
  return journals;
}

function hasMarker(body: string): boolean {
  return isStateBody(body) || /(?:^|\n)[\t ]*Spur review state v/.test(body);
}

function assertApp(row: Record<string, unknown>, identity: AppAccess): void {
  const app = row.performed_via_github_app;
  if (
    object(row.user).login !== identity.actor ||
    (app !== null && app !== undefined && object(app).id !== identity.appId)
  )
    throw new ReviewAppError("lane-assessment-author-mismatch");
}

function assertImmutableComment(row: Record<string, unknown>, scope: Scope): void {
  const created = row.created_at;
  if (
    typeof created !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(created) ||
    !Number.isFinite(Date.parse(created)) ||
    row.updated_at !== created ||
    (row.issue_url !== undefined &&
      row.issue_url !== `https://api.github.com/repos/${scope.repo}/issues/${scope.pr}`)
  )
    throw new ReviewAppError("lane-assessment-history-unverified");
}

function verifyScope(pull: Record<string, unknown>, scope: Scope, baseBranch?: string): void {
  const head = object(pull.head);
  const base = object(pull.base);
  if (
    pull.state !== "open" ||
    head.sha !== scope.H ||
    base.sha !== scope.B ||
    object(base.repo).full_name !== scope.repo ||
    (baseBranch !== undefined && base.ref !== baseBranch)
  )
    throw new ReviewAppError("revision-changed");
}

function uniqueRows(values: unknown[]): Record<string, unknown>[] {
  const rows = values.map(object);
  if (new Set(rows.map((row) => integer(row.id))).size !== rows.length)
    throw new ReviewAppError("lane-assessment-history-unverified");
  return rows;
}

function approveBinding(
  review: Record<string, unknown>,
  state: LaneState,
  identity: AppAccess,
  purpose: "effective" | "historical",
): CurrentLaneAssessmentBinding {
  assertApp(review, identity);
  const body = string(review.body);
  const trailer = body.match(
    /\n\n<!--\n\nSpur review attempt: ([\w.-]+)\nLane: (code|browser)\nH: ([a-f0-9]{40})\nB: ([a-f0-9]{40})\nContractDigest: ([a-f0-9]{64})\nStatus: APPROVED\n-->\n\nWritten by Spur · ([\w.-]+)$/,
  );
  if (
    !trailer ||
    (body.match(/\nSpur review attempt: /g) ?? []).length !== 1 ||
    trailer[1] !== state.attempt ||
    trailer[2] !== state.lane ||
    trailer[3] !== state.H ||
    trailer[4] !== state.B ||
    trailer[6] !== state.session ||
    state.status !== "APPROVED" ||
    state.reviewId !== review.id ||
    !(review.state === "APPROVED" || (purpose === "historical" && review.state === "DISMISSED")) ||
    review.commit_id !== state.H ||
    !state.assessment
  )
    throw new ReviewAppError("stale-lane-assessment");
  return {
    repo: state.repo,
    pr: state.pr,
    lane: state.lane,
    H: state.H,
    B: state.B,
    session: state.session,
    attempt: state.attempt,
    contractDigest: string(trailer[5]),
    appId: identity.appId,
    actor: identity.actor,
    reviewId: integer(review.id),
    verdict: "APPROVED",
    evidenceDigest: state.evidenceDigest,
    baseBranch: state.assessment.manifest.baseBranch,
    changedPaths: [],
  };
}

function assertCoverage(assessment: InterfaceAssessment, binding: CurrentLaneAssessmentBinding) {
  const paths = new Set(binding.changedPaths);
  if (
    assessment.status !== "required" ||
    assessment.manifest.repository !== binding.repo ||
    assessment.manifest.baseBranch !== binding.baseBranch ||
    assessment.dispositions.length !== paths.size ||
    assessment.dispositions.some(({ path }) => !paths.has(path))
  )
    throw new ReviewAppError("lane-assessment-coverage-mismatch");
}

type Snapshot = Awaited<ReturnType<typeof assessmentSnapshot>>;

async function assessmentSnapshot(
  app: GitHubApp,
  identity: AppAccess,
  directory: string,
  scope: Scope,
  strict: boolean,
) {
  const path = `/repos/${scope.repo}/pulls/${scope.pr}`;
  const commentsPath = `/repos/${scope.repo}/issues/${scope.pr}/comments`;
  const pull = object(await app.request(path));
  verifyScope(pull, scope);
  const baseBranch = string(object(pull.base).ref);
  const allComments = uniqueRows(await app.history(commentsPath));
  if (
    allComments.some(
      (row, index) => index > 0 && integer(row.id) <= integer(allComments[index - 1]?.id),
    ) ||
    (pull.comments !== undefined && pull.comments !== allComments.length)
  )
    throw new ReviewAppError("lane-assessment-history-unverified");
  const laneComments = allComments.filter((row) => {
    if (typeof row.body !== "string" || !hasMarker(row.body)) return false;
    if (object(row.user).login !== identity.actor) {
      if (
        row.performed_via_github_app &&
        object(row.performed_via_github_app).id === identity.appId
      )
        throw new ReviewAppError("lane-assessment-author-mismatch");
      return false;
    }
    assertApp(row, identity);
    return true;
  });
  const comments = laneComments.map((row) => ({
    id: integer(row.id),
    body: string(row.body),
    appId: identity.appId,
    actor: identity.actor,
  }));
  const reviews = uniqueRows(await app.history(`${path}/reviews`)).filter(
    (row) => object(row.user).login === identity.actor,
  );
  const journals = await readJournals(directory, scope);
  const complete =
    strict || journals.length > 0 || comments.some(({ body }) => !isLaneStateV1Body(body));
  let changedPaths: string[] = [];
  if (complete) {
    for (const row of laneComments) assertImmutableComment(row, scope);
    const changed = integer(pull.changed_files);
    if (changed > 3000 || pull.comments !== allComments.length)
      throw new ReviewAppError("lane-assessment-coverage-unverified");
    changedPaths = (await app.history(`${path}/files`)).map((row) => string(object(row).filename));
    if (changedPaths.length !== changed || new Set(changedPaths).size !== changed)
      throw new ReviewAppError("lane-assessment-coverage-unverified");
  }
  const fresh = object(await app.request(path));
  verifyScope(fresh, scope, baseBranch);
  if (pull.comments !== fresh.comments || pull.changed_files !== fresh.changed_files)
    throw new ReviewAppError("lane-assessment-history-unverified");
  return { baseBranch, comments, reviews, journals, changedPaths, complete };
}

async function stableSnapshot(
  app: GitHubApp,
  identity: AppAccess,
  directory: string,
  scope: Scope,
  strict: boolean,
): Promise<Snapshot> {
  const first = await assessmentSnapshot(app, identity, directory, scope, strict);
  const second = await assessmentSnapshot(app, identity, directory, scope, strict);
  if (digest(first) !== digest(second))
    throw new ReviewAppError("lane-assessment-history-unverified");
  return second;
}

function resolveSnapshot(snapshot: Snapshot, scope: Scope, identity: AppAccess, pending?: string) {
  const latest = snapshot.comments.filter(({ body }) => isLaneStateV1Body(body)).at(-1);
  if (!latest) throw new ReviewAppError("lane-assessment-attestation-missing");
  const state = readStateBody(latest.body);
  const review = effectiveNativeReview(snapshot.reviews, { login: identity.actor });
  if (
    state.repo !== scope.repo ||
    state.pr !== scope.pr ||
    state.lane !== scope.lane ||
    state.H !== scope.H ||
    state.B !== scope.B ||
    state.status !== "APPROVED" ||
    !state.assessment ||
    state.assessment.manifest.repository !== scope.repo ||
    state.assessment.manifest.baseBranch !== snapshot.baseBranch ||
    !review ||
    review.id !== state.reviewId ||
    review.state !== "APPROVED" ||
    review.commit_id !== scope.H
  )
    throw new ReviewAppError("stale-lane-assessment");
  const binding = {
    ...approveBinding(review, state, identity, "effective"),
    changedPaths: snapshot.changedPaths,
  };
  if (!snapshot.complete) return { assessment: state.assessment, confirmations: [] };
  const correctionRows = snapshot.comments.filter(({ body }) => !isLaneStateV1Body(body));
  const confirmations = snapshot.journals.flatMap((journal) => {
    const matched = correctionRows.filter(({ body }) => body === journal.body);
    if (journal.noWrite) {
      if (matched.length) throw new ReviewAppError("lane-assessment-history-unverified");
      return [];
    }
    if (!matched.length && journal.confirmedId === undefined && pending === journal.file) return [];
    const exact = matched[0];
    if (!exact || matched.length !== 1 || (journal.confirmedId && journal.confirmedId !== exact.id))
      throw new ReviewAppError("lane-assessment-history-unverified");
    return [{ journal, id: exact.id, bodyDigest: bodyDigest(exact.body) }];
  });
  if (confirmations.length !== correctionRows.length)
    throw new ReviewAppError("lane-assessment-history-unverified");
  const historicalApprovals = correctionRows.flatMap((row) => {
    const correction = readAssessmentCorrectionBody(row.body);
    if (correction.reviewId === binding.reviewId) return [];
    const original = snapshot.comments.find(({ id }) => id === correction.originalCommentId);
    const historical = snapshot.reviews.find(({ id }) => id === correction.reviewId);
    if (!original || !historical) throw new ReviewAppError("lane-assessment-history-unverified");
    const {
      changedPaths: _paths,
      baseBranch: _base,
      ...approval
    } = approveBinding(historical, readStateBody(original.body), identity, "historical");
    return [{ ...approval, verdict: "APPROVED" as const }];
  });
  const resolved = resolveLaneAssessment(binding, {
    status: "complete-stable",
    comments: snapshot.comments,
    historicalApprovals,
    knownCorrections: confirmations.map(({ id, bodyDigest }) => ({ id, bodyDigest })),
  });
  return { ...resolved, binding, confirmations, nativeBody: string(review.body) };
}

async function confirmJournals(
  app: GitHubApp,
  identity: AppAccess,
  scope: Scope,
  confirmations: { journal: Journal; id: number }[],
): Promise<void> {
  for (const { journal, id } of confirmations) {
    const row = object(await app.request(`/repos/${scope.repo}/issues/comments/${id}`));
    assertApp(row, identity);
    assertImmutableComment(row, scope);
    if (row.id !== id || row.body !== journal.body)
      throw new ReviewAppError("lane-assessment-history-unverified");
    const file = `${journal.file}.confirmed`;
    if (!(await exclusiveRecord(file, String(id))) && (await readRecord(file)) !== String(id))
      throw new ReviewAppError("lane-assessment-history-unverified");
  }
}

export async function readLaneAssessment(
  app: GitHubApp,
  identity: AppAccess,
  root: string,
  scope: Scope,
): Promise<InterfaceAssessment> {
  const directory = await canonicalDirectory(root, scope);
  const snapshot = await stableSnapshot(app, identity, directory, scope, false);
  const result = resolveSnapshot(snapshot, scope, identity);
  await confirmJournals(app, identity, scope, result.confirmations);
  return result.assessment;
}

export async function appendLaneAssessment(
  app: GitHubApp,
  identity: AppAccess,
  root: string,
  request: AssessmentAttempt,
) {
  const directory = await canonicalDirectory(root, request);
  const canonical = join(directory, `${request.lane}.json`);
  const claimed = join(await realpath(dirname(expand(request.receipt))), `${request.lane}.json`);
  if (claimed !== canonical || expand(request.receipt).split("/").at(-1) !== `${request.lane}.json`)
    throw new ReviewAppError("receipt-path-mismatch");
  const original = await readRecord(canonical);
  const receipt = object(JSON.parse(original) as unknown);
  if (
    receipt.repository !== request.repo ||
    receipt.PR !== request.pr ||
    receipt.lane !== request.lane ||
    receipt.session !== request.session ||
    receipt.attempt !== request.attempt ||
    receipt.H !== request.H ||
    receipt.B !== request.B ||
    receipt.contractDigest !== request.contractDigest ||
    receipt.inputDigest !== request.original.inputDigest(canonical) ||
    receipt.appId !== identity.appId ||
    receipt.status !== "APPROVED" ||
    receipt.localVerdict !== "APPROVED" ||
    receipt.mutationStarted !== true ||
    object(receipt.feedbackPublication).status !== "confirmed"
  )
    throw new ReviewAppError("assessment-receipt-mismatch");

  const file = journalFile(directory, request.lane, request.attempt);
  const preexisting = (await readJournals(directory, request)).find((row) => row.file === file);
  const receiptEvidenceDigest = digest({ rows: receipt.evidence, coverage: receipt.coverage });
  if (preexisting) {
    const intent = preexisting.correction;
    if (
      intent.H !== request.H ||
      intent.B !== request.B ||
      intent.session !== request.session ||
      intent.appId !== identity.appId ||
      intent.actor !== identity.actor ||
      intent.contractDigest !== request.contractDigest ||
      intent.reviewId !== receipt.reviewId ||
      intent.evidenceDigest !== receiptEvidenceDigest ||
      intent.oldAssessmentDigest !== request.original.assessmentDigest ||
      digest(intent.assessment) !== digest(request.assessment)
    )
      throw new ReviewAppError("assessment-attempt-conflict");
  }
  const unknown = (correctionDigest: string) => ({ status: "UNKNOWN" as const, correctionDigest });
  const assess = async () => {
    const snapshot = await stableSnapshot(app, identity, directory, request, true);
    return { snapshot, result: resolveSnapshot(snapshot, request, identity, file) };
  };
  const checked = await assess().catch((error: unknown) => {
    if (!preexisting || preexisting.noWrite) throw error;
    return null;
  });
  if (!checked && preexisting) return unknown(preexisting.correction.correctionDigest);
  if (!checked) throw new ReviewAppError("lane-assessment-history-unverified");
  const { snapshot, result } = checked;
  const existing = snapshot.journals.find((row) => row.file === file);
  if (preexisting && !existing) {
    if (preexisting.noWrite) throw new ReviewAppError("lane-assessment-history-unverified");
    return unknown(preexisting.correction.correctionDigest);
  }
  if (!("binding" in result)) throw new ReviewAppError("stale-lane-assessment");
  const binding = result.binding;
  if (
    binding.session !== request.session ||
    binding.attempt !== request.attempt ||
    binding.contractDigest !== request.contractDigest ||
    binding.reviewId !== receipt.reviewId ||
    binding.evidenceDigest !== receiptEvidenceDigest ||
    result.nativeBody !== request.original.nativeBody ||
    digest(result.original.state.assessment) !== request.original.assessmentDigest
  )
    throw new ReviewAppError("assessment-receipt-mismatch");
  if (result.original.state.assessment?.status !== "required")
    throw new ReviewAppError("assessment-original-not-required");
  assertCoverage(request.assessment, binding);
  const { changedPaths: _paths, baseBranch: _base, ...approval } = binding;
  const body = assessmentCorrectionBody({
    ...approval,
    verdict: "APPROVED",
    originalCommentId: result.original.id,
    originalBodyDigest: result.original.bodyDigest,
    oldAssessmentDigest: digest(result.original.state.assessment),
    assessment: request.assessment,
  });
  const correction = readAssessmentCorrectionBody(body);
  const noWriteResult = (outcome: NoWrite) => ({
    ...outcome,
    correctionDigest: correction.correctionDigest,
  });
  const persistNoWrite = async (outcome: NoWrite) => {
    const record = noWriteRecord(file, correction.correctionDigest, outcome);
    if (
      !(await exclusiveRecord(record.path, record.value)) &&
      (await readRecord(record.path)) !== record.value
    )
      throw new ReviewAppError("invalid-assessment-journal");
    return noWriteResult(outcome);
  };
  if (existing && existing.body !== body) throw new ReviewAppError("assessment-attempt-conflict");
  const finish = async () => {
    try {
      const { result: settled } = await assess();
      const confirmation = settled.confirmations.find((row) => row.journal.file === file);
      if (!confirmation || confirmation.journal.body !== body)
        return unknown(correction.correctionDigest);
      await confirmJournals(app, identity, request, settled.confirmations);
      return {
        status: "CONFIRMED" as const,
        commentId: confirmation.id,
        correctionDigest: correction.correctionDigest,
      };
    } catch {
      return unknown(correction.correctionDigest);
    }
  };

  if (existing) return existing.noWrite ? noWriteResult(existing.noWrite) : finish();
  const publishFresh = async () => {
    const locked = await stableSnapshot(app, identity, directory, request, true);
    const current = locked.journals.find(
      (journal) => journal.file === file && journal.body === body,
    );
    if (current) {
      if (!current.noWrite) return finish();
      if ((await readRecord(canonical)) !== original)
        throw new ReviewAppError("assessment-receipt-mismatch");
      resolveSnapshot(locked, request, identity, file);
      return noWriteResult(current.noWrite);
    }
    if (digest(locked) !== digest(snapshot) || (await readRecord(canonical)) !== original)
      throw new ReviewAppError("lane-assessment-history-unverified");
    if (!(await exclusiveRecord(file, body))) {
      if ((await readRecord(file)) !== body)
        throw new ReviewAppError("assessment-attempt-conflict");
      return finish();
    }
    try {
      const fresh = await stableSnapshot(app, identity, directory, request, true);
      const before = { ...fresh, journals: fresh.journals.filter((row) => row.file !== file) };
      if (digest(before) !== digest(locked) || (await readRecord(canonical)) !== original)
        throw new ReviewAppError("lane-assessment-history-unverified");
    } catch {
      // Only the pre-dispatch path can prove the App write was never invoked.
      return persistNoWrite({ status: "ABORTED" });
    }
    try {
      await app.request(`/repos/${request.repo}/issues/${request.pr}/comments`, "POST", { body });
    } catch (error) {
      if (error instanceof GitHubHttpError && isAssessmentRejection(error.status))
        return persistNoWrite({ status: "REJECTED", httpStatus: error.status });
      // Once dispatch starts, absence cannot distinguish a lost write from a lost response.
    }
    return finish();
  };
  try {
    return await withLaneLocks(directory, [request.lane], publishFresh, {
      requireRebootCustody: true,
    });
  } catch (error) {
    if (!(error instanceof ReviewAppError) || error.category !== "receipt-reboot-custody-unproven")
      throw error;
    // A concurrent writer may have registered an intent before the refusal.
    // Recover only matching existing evidence without taking a publication lock.
    const concurrent = (await readJournals(directory, request)).find((row) => row.file === file);
    if (!concurrent) throw error;
    if (concurrent.body !== body) throw new ReviewAppError("assessment-attempt-conflict");
    if (!concurrent.noWrite) return finish();
    const { snapshot: latest } = await assess();
    const verified = latest.journals.find((row) => row.file === file && row.body === body);
    if (!verified?.noWrite || digest(verified.noWrite) !== digest(concurrent.noWrite))
      throw new ReviewAppError("lane-assessment-history-unverified");
    if ((await readRecord(canonical)) !== original)
      throw new ReviewAppError("assessment-receipt-mismatch");
    return noWriteResult(verified.noWrite);
  }
}
