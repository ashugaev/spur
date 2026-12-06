import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parse } from "yaml";
import { integer, object, string, ReviewAppError } from "./github-app.js";
import { requiredCiJobNames } from "./ci-job-definitions.js";
import {
  GateGitHub,
  readGateSnapshot,
  evaluateSnapshot,
  changedEvidenceCategories,
  workflowPath,
  type GatePolicy,
} from "./review-gate.js";

type WakeTarget = { number?: number; head?: string };

export async function verifyWake(
  api: GateGitHub,
  repo: string,
  event: string,
  payload: unknown,
): Promise<WakeTarget> {
  if (["issue_comment", "pull_request_target"].includes(event)) {
    const data = object(payload);
    const pr = event === "issue_comment" ? object(data.issue) : object(data.pull_request);
    if (event === "issue_comment" && !pr.pull_request) return {};
    return { number: integer(pr.number) };
  }
  if (["push", "workflow_dispatch"].includes(event)) return {};
  if (event !== "workflow_run") throw new ReviewAppError("unauthorized-gate-event");
  const hint = object(object(payload).workflow_run);
  const run = object(await api.request(`/repos/${repo}/actions/runs/${integer(hint.id)}`));
  if (
    object(run.repository).full_name !== repo ||
    !["pull_request", "pull_request_review", "push", "workflow_dispatch"].includes(
      String(run.event),
    ) ||
    run.run_attempt !== hint.run_attempt
  )
    throw new ReviewAppError("unauthorized-upstream-run");
  const file = run.event === "pull_request_review" ? "review-wake.yml" : "ci.yml";
  const workflow = object(await api.request(`/repos/${repo}/actions/workflows/${file}`));
  if (
    run.workflow_id !== workflow.id ||
    workflowPath(run.path) !== `.github/workflows/${file}` ||
    workflow.path !== workflowPath(run.path)
  )
    throw new ReviewAppError("unauthorized-upstream-workflow");
  // An upstream run wakes reconciliation only. Its conclusion, PR list and artifacts grant no verdict.
  return typeof run.head_sha === "string" && /^[a-f0-9]{40}$/.test(run.head_sha)
    ? { head: run.head_sha }
    : {};
}
export async function produceGates(
  api: GateGitHub,
  policy: GatePolicy,
  target: WakeTarget = {},
  readbackDelaysMs: readonly number[] = [3_000, 10_000],
): Promise<void> {
  const started = Date.now();
  const active = () => {
    if (api.scopeSignal?.aborted) throw new ReviewAppError("gate-reconciliation-timeout");
  };
  active();
  process.stderr.write(`${JSON.stringify({ phase: "candidate-list" })}\n`);
  const prs = await api.pages(`/repos/${policy.repository}/pulls?state=open`);
  active();
  const matches = (candidate: Record<string, unknown>) =>
    target.number !== undefined
      ? candidate.number === target.number
      : target.head !== undefined &&
        candidate.head !== null &&
        typeof candidate.head === "object" &&
        !Array.isArray(candidate.head) &&
        object(candidate.head).sha === target.head;
  prs.sort(
    (a, b) =>
      Number(matches(b)) - Number(matches(a)) ||
      String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")) ||
      Number(a.number) - Number(b.number),
  );
  if (!prs.some(matches))
    process.stderr.write(`${JSON.stringify({ phase: "wake-target-unavailable" })}\n`);
  let incomplete = false;
  for (const candidate of prs) {
    active();
    let checkId: number | undefined;
    let failureCheck: { head: string; externalId: string; appId: number } | undefined;
    let nativeNegativeCompletion = false;
    let phase = "candidate-read";
    const progress = (category?: string, outcome?: string) =>
      process.stderr.write(
        `${JSON.stringify({
          pr: Number.isSafeInteger(candidate.number) ? candidate.number : undefined,
          checkId,
          phase,
          elapsedMs: Date.now() - started,
          category,
          outcome,
        })}\n`,
      );
    const path = `/repos/${policy.repository}/check-runs`;
    try {
      const number = integer(candidate.number);
      const pr = object(await api.request(`/repos/${policy.repository}/pulls/${number}`));
      active();
      const H = string(object(pr.head).sha),
        B = string(object(pr.base).sha);
      phase = "check-create";
      progress();
      const check = object(
        await api.request(path, "POST", {
          name: "Spur Approval Gate",
          head_sha: H,
          status: "in_progress",
          external_id: `${number}:${H}:${B}`,
        }),
      );
      if (
        check.name !== "Spur Approval Gate" ||
        check.head_sha !== H ||
        object(check.app).slug !== "github-actions"
      )
        throw new ReviewAppError("unverified-check-writer");
      checkId = integer(check.id);
      const app = object(check.app);
      if (
        check.external_id === `${number}:${H}:${B}` &&
        Number.isSafeInteger(app.id) &&
        Number(app.id) > 0
      )
        failureCheck = { head: H, externalId: `${number}:${H}:${B}`, appId: integer(app.id) };
      active();
      phase = "snapshot-before";
      progress();
      const reviews = await api.pages(`/repos/${policy.repository}/pulls/${number}/reviews`);
      active();
      const mayApprove = [policy.codeActor, policy.browserActor].every((actor) =>
        reviews.some(
          (row) =>
            row.user !== null &&
            typeof row.user === "object" &&
            !Array.isArray(row.user) &&
            object(row.user).id === actor &&
            row.state === "APPROVED" &&
            row.commit_id === H,
        ),
      );
      let approved = false;
      let summary = "native-approval-missing";
      if (mayApprove) {
        const before = await readGateSnapshot(api, policy, number);
        active();
        const result = evaluateSnapshot(policy, number, before);
        phase = "snapshot-after";
        progress();
        const finalSnapshot = await readGateSnapshot(api, policy, number);
        const after = evaluateSnapshot(policy, number, finalSnapshot);
        active();
        const fresh =
          result.fingerprint === after.fingerprint &&
          result.H === H &&
          result.B === B &&
          result.H === after.H &&
          result.B === after.B;
        approved = fresh && result.status === "APPROVED" && after.status === "APPROVED";
        summary = fresh
          ? after.reason
          : `Evidence changed during evaluation: ${changedEvidenceCategories(before, finalSnapshot)}`;
      }
      nativeNegativeCompletion = !mayApprove;
      phase = "completion-write";
      progress();
      active();
      await api.request(`${path}/${integer(check.id)}`, "PATCH", {
        status: "completed",
        conclusion: approved ? "success" : "failure",
        output: {
          title: approved ? "All approval gates pass" : "Approval blocked",
          summary,
        },
      });
      active();
      phase = "completion-confirmed";
      progress();
    } catch (error) {
      if (api.scopeSignal?.aborted) {
        progress(
          "gate-reconciliation-timeout",
          phase === "completion-write" ? "UNKNOWN" : undefined,
        );
        throw new ReviewAppError("gate-reconciliation-timeout");
      }
      progress(error instanceof ReviewAppError ? error.category : "gate-candidate-unavailable");
      const canConfirmFailure =
        nativeNegativeCompletion &&
        phase === "completion-write" &&
        error instanceof ReviewAppError &&
        error.category === "gate-http-404";
      let failureConfirmed = false;
      if (checkId !== undefined) {
        try {
          active();
          phase = "failure-write";
          progress();
          await api.request(`${path}/${checkId}`, "PATCH", {
            status: "completed",
            conclusion: "failure",
            output: { title: "Approval blocked", summary: "Candidate evidence unavailable" },
          });
          active();
          if (canConfirmFailure && failureCheck) {
            phase = "failure-readback";
            // A failure PATCH acknowledged after a check-run 404 can read back stale; re-read before giving up.
            for (const delay of [0, ...readbackDelaysMs]) {
              if (delay > 0) await sleep(delay, undefined, { signal: api.scopeSignal });
              active();
              progress();
              try {
                const readback = object(await api.request(`${path}/${checkId}`));
                active();
                const writer = object(readback.app);
                const output = object(readback.output);
                failureConfirmed =
                  readback.id === checkId &&
                  readback.name === "Spur Approval Gate" &&
                  readback.head_sha === failureCheck.head &&
                  readback.external_id === failureCheck.externalId &&
                  writer.id === failureCheck.appId &&
                  writer.slug === "github-actions" &&
                  readback.status === "completed" &&
                  readback.conclusion === "failure" &&
                  output.title === "Approval blocked" &&
                  output.summary === "Candidate evidence unavailable";
                if (failureConfirmed) break;
                progress("failure-readback-mismatch");
              } catch (error) {
                if (
                  api.scopeSignal?.aborted ||
                  !(error instanceof ReviewAppError) ||
                  /^gate-http-(401|403|429)$/.test(error.category)
                )
                  throw error;
                progress(error.category);
              }
            }
            if (failureConfirmed) {
              phase = "failure-confirmed";
              progress();
            }
          }
        } catch {
          if (api.scopeSignal?.aborted) progress("gate-reconciliation-timeout", "UNKNOWN");
          active();
          /* Publication remains unconfirmed. */
        }
      }
      incomplete ||= !failureConfirmed;
    }
  }
  active();
  if (incomplete) throw new ReviewAppError("gate-reconciliation-incomplete");
}
export async function runProducer(env: NodeJS.ProcessEnv): Promise<void> {
  const signal = AbortSignal.timeout(15 * 60_000);
  const repo = string(env.GITHUB_REPOSITORY);
  const api = new GateGitHub(string(env.GITHUB_TOKEN), undefined, signal);
  let payload: unknown;
  try {
    payload = JSON.parse(await readFile(string(env.GITHUB_EVENT_PATH), "utf8"));
  } catch {
    throw new ReviewAppError("invalid-gate-event");
  }
  process.stderr.write(`${JSON.stringify({ phase: "wake-validation" })}\n`);
  const target = await verifyWake(api, repo, string(env.GITHUB_EVENT_NAME), payload);
  const ciPath = resolve(fileURLToPath(new URL("../../.github/workflows/ci.yml", import.meta.url)));
  const definition = object(parse(await readFile(ciPath, "utf8")));
  const jobs = requiredCiJobNames(definition);
  const workflow = object(await api.request(`/repos/${repo}/actions/workflows/ci.yml`));
  if (workflow.path !== ".github/workflows/ci.yml")
    throw new ReviewAppError("ci-workflow-mismatch");
  const repository = object(await api.request(`/repos/${repo}`));
  const policy: GatePolicy = {
    repository: repo,
    baseBranch: string(repository.default_branch),
    codeActor: integer(Number(env.SPUR_CODE_REVIEW_ACTOR)),
    browserActor: integer(Number(env.SPUR_BROWSER_REVIEW_ACTOR)),
    ciWorkflowId: integer(workflow.id),
    ciJobs: jobs,
  };
  if (policy.codeActor === policy.browserActor) throw new ReviewAppError("duplicate-review-actors");
  await produceGates(api, policy, target);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runProducer(process.env).catch((error: unknown) => {
    process.stderr.write(`${error instanceof ReviewAppError ? error.category : "gate-internal"}\n`);
    process.exitCode = 1;
  });
}
