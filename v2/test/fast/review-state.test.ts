import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { GitHubApp } from "../../src/github-app.js";
import { digest, parseAssessment } from "../../src/review-interface.js";
import { plan, capability, defect } from "./review-feedback.fixture.js";
import {
  consentMarker,
  consentBody,
  readConsentBody,
  isStateBody,
  isConsentBody,
  publishConsentState,
  publishLaneState,
  parseFeedback,
  feedbackSummary,
  readStateBody,
  stateBody,
  stateMarker,
  assessmentCorrectionMarker,
  readAssessmentCorrectionBody,
  resolveLaneAssessment,
  type ConsentState,
  type CurrentLaneAssessmentBinding,
  type LaneAssessmentCorrection,
  type LaneAssessmentHistory,
  type LaneState,
} from "../../src/review-state.js";
afterEach(() => vi.restoreAllMocks());
const state: LaneState = {
  version: 1,
  repo: "owner/repo",
  pr: 1,
  session: "review-a",
  attempt: "a",
  lane: "code",
  H: "a".repeat(40),
  B: "b".repeat(40),
  status: "PENDING",
  evidenceDigest: "c".repeat(64),
  reviewId: null,
  assessment: null,
  feedback: plan,
};
test("state marker survives readback with actual session footer", () => {
  expect(readStateBody(stateBody(state))).toEqual(state);
  expect(stateBody(state)).toContain("Written by Spur · review-a");
});
test.each([
  ["PENDING", plan],
  ["BLOCKED", capability],
  ["CHANGES_REQUESTED", defect],
] as const)(
  "%s publishes readable required feedback outside hidden envelope",
  (status, feedback) => {
    const value = {
      ...state,
      status,
      feedback,
      reviewId: 1,
      assessment: {
        status: "N/A" as const,
        manifest: {
          version: 1 as const,
          repository: "owner/repo",
          baseBranch: "main",
          surfaces: [],
        },
        dispositions: [],
      },
    };
    const body = stateBody(value);
    const visible = body.split("\n\n<!--")[0] ?? "";
    for (const label of [
      "Reason:",
      "Check:",
      "Observed:",
      "Expected:",
      "Evidence:",
      "Next action:",
      "Actor:",
    ])
      expect(visible).toContain(label);
    if (status === "BLOCKED")
      expect(visible).toContain(
        `Unproven: ${capability.kind === "capability" ? capability.unproven : ""}`,
      );
    expect(readStateBody(body)).toEqual(value);
  },
);
test("new bare statuses fail before authentication; historical bare state remains readable", async () => {
  const { feedback: _feedback, ...bare } = state;
  expect(readStateBody(`${stateMarker}${JSON.stringify(bare)}`)).toEqual(bare);
  const app = new GitHubApp({ appId: 1, keyPath: "unused" }, "owner/repo");
  const auth = vi.spyOn(app, "authenticate");
  for (const status of ["PENDING", "BLOCKED", "CHANGES_REQUESTED"] as const)
    await expect(publishLaneState(app, { ...bare, status })).rejects.toThrow();
  expect(auth).not.toHaveBeenCalled();
});
test("feedback rejects blanks, misclassification and safely displays delimiter injection", () => {
  for (const field of ["reason", "check", "observed", "expected", "evidence", "action", "actor"])
    expect(() => stateBody({ ...state, feedback: { ...plan, [field]: " \n\t" } })).toThrow();
  for (const control of ["\u0000", "\u001f", " ", "\u007f"]) {
    expect(() => stateBody({ ...state, feedback: { ...plan, reason: control } })).toThrow();
    const feedback = { ...plan, reason: `left${control}right` };
    const body = stateBody({ ...state, feedback });
    expect(body.split("\n\n<!--")[0]).toContain("Reason: left right");
    expect(readStateBody(body).feedback).toEqual(feedback);
  }
  expect(() => stateBody({ ...state, status: "BLOCKED", feedback: defect })).toThrow();
  const malicious = {
    ...plan,
    reason: "<!-- hidden -->\n[hide](url) ![image](url) `code` *text* <span>",
  };
  const body = stateBody({ ...state, feedback: malicious });
  expect(body.split("\n\n<!--")[0]).not.toMatch(/<!--|<span>|\[hide\]|`code`|\*text\*/);
  expect(readStateBody(body).feedback).toEqual(malicious);
});
test.each([0, 10, 13, 32, 127])(
  "feedback rejects blank ASCII %i and normalizes it in visible text",
  (code) => {
    const character = String.fromCharCode(code);
    expect(() => stateBody({ ...state, feedback: { ...plan, reason: character } })).toThrow(
      "invalid-review-feedback",
    );
    const feedback = { ...plan, reason: `before${character}${character}after` };
    const body = stateBody({ ...state, feedback });
    expect(body.split("\n\n<!--")[0]).toContain("Reason: before after;");
    expect(readStateBody(body).feedback).toEqual(feedback);
  },
);
test("feedback preserves non-ASCII controls outside the normalized range", () => {
  const feedback = { ...plan, reason: "before\u0085after" };
  const body = stateBody({ ...state, feedback });
  expect(body.split("\n\n<!--")[0]).toContain(`Reason: ${feedback.reason};`);
  expect(readStateBody(body).feedback).toEqual(feedback);
});
test("feedback rejects the entire ASCII control-only range and retains other text", () => {
  const codes = [...Array.from({ length: 33 }, (_, index) => index), 127];
  for (const code of codes) {
    const value = String.fromCharCode(code).repeat(3);
    for (const field of ["reason", "check", "observed", "expected", "evidence", "action", "actor"])
      expect(() => parseFeedback({ ...plan, [field]: value }, "PENDING")).toThrow(
        "invalid-review-feedback",
      );
    expect(() => parseFeedback({ ...capability, unproven: value }, "BLOCKED")).toThrow(
      "invalid-review-feedback",
    );
  }
  for (let code = 33; code < 127; code++) {
    const reason = `x${String.fromCharCode(code)}y`;
    expect(parseFeedback({ ...plan, reason }, "PENDING").reason).toBe(reason);
  }
  expect(parseFeedback({ ...plan, reason: "  x\u0085y\u00a0z\u2003w  " }, "PENDING").reason).toBe(
    "x\u0085y\u00a0z\u2003w",
  );
});
test("feedback summaries collapse runs across the exact ASCII range without Unicode normalization", () => {
  const controls = String.fromCharCode(...Array.from({ length: 33 }, (_, index) => index), 127);
  const feedback = parseFeedback(
    { ...plan, reason: `x${controls}y${controls}z`, check: "x\u0085y\u00a0z\u2003w" },
    "PENDING",
  );
  expect(feedbackSummary(feedback)).toContain("Reason: x y z; Check: x\u0085y\u00a0z\u2003w;");
});
test("malformed reserved records and evidence-free approvals fail", () => {
  expect(() => readStateBody("Spur review state v1\n{broken}")).toThrow();
  expect(() => stateBody({ ...state, status: "APPROVED" })).toThrow();
});
test("shared authority revocation rejects late approval; fresh current requester can approve", async () => {
  const app = new GitHubApp({ appId: 1, keyPath: "unused" }, "owner/repo");
  vi.spyOn(app, "authenticate").mockResolvedValue({
    appId: 1,
    actor: "code[bot]",
    installationId: 1,
    repositoryId: 1,
    permissions: { pull_requests: "write", metadata: "read" },
  });
  const consent: ConsentState = {
    version: 1,
    repo: "owner/repo",
    pr: 5,
    task: "workspace",
    branch: "feature/example",
    baseBranch: "main",
    manifestDigest: "a".repeat(64),
    baselineDigest: "b".repeat(64),
    challenge: "first",
    decision: "approved",
    generation: 1,
  };
  const rows = [
    {
      id: 1,
      body: `${consentMarker}${JSON.stringify({ ...consent, decision: "revoked", generation: 2, challenge: "second" })}`,
      user: { login: "code[bot]" },
    },
  ];
  vi.spyOn(app, "history").mockImplementation(async () => rows);
  const request = vi.spyOn(app, "request").mockImplementation(async (_path, method, payload) => {
    if (method === "POST") {
      const row = {
        id: rows.length + 1,
        body: (payload as { body: string }).body,
        user: { login: "code[bot]" },
      };
      rows.push(row);
      return row;
    }
    return rows.at(-1);
  });
  await expect(publishConsentState(app, consent, "requester-a")).rejects.toThrow(
    "consent-superseded",
  );
  await expect(
    publishConsentState(app, { ...consent, task: "another-workspace", generation: 3 }),
  ).rejects.toThrow("consent-authority-handoff-required");
  expect(request).not.toHaveBeenCalled();
  await publishConsentState(app, { ...consent, generation: 3, challenge: "third" }, "requester-b");
  expect(rows.at(-1)?.body).toContain("Written by Spur · requester-b");
  expect(rows.at(-1)?.body).toContain('"task":"workspace"');
});
test.each([
  "decision",
  "challenge",
  "hidden-revoke",
  "duplicate",
  "renewal",
  "foreign-scope",
  "foreign-authority",
])(
  "publisher authoritative generation %s validates all highest rows before idempotence or POST",
  async (scenario) => {
    const app = new GitHubApp({ appId: 1, keyPath: "unused" }, "owner/repo");
    vi.spyOn(app, "authenticate").mockResolvedValue({
      appId: 1,
      actor: "code[bot]",
      installationId: 1,
      repositoryId: 1,
      permissions: { pull_requests: "write", metadata: "read" },
    });
    const candidate: ConsentState = {
      version: 1,
      repo: "owner/repo",
      pr: 5,
      task: "workspace",
      branch: "feature/example",
      baseBranch: "main",
      manifestDigest: "a".repeat(64),
      baselineDigest: "b".repeat(64),
      challenge: "two",
      decision: "approved",
      generation: 2,
    };
    const prior: ConsentState = {
      ...candidate,
      ...(scenario === "decision" || scenario === "hidden-revoke" || scenario === "renewal"
        ? { decision: "revoked" }
        : {}),
      ...(scenario === "challenge" ? { challenge: "different" } : {}),
      ...(scenario === "foreign-scope" ? { baseBranch: "other" } : {}),
      ...(scenario === "foreign-authority" ? { task: "other" } : {}),
    };
    const row = (state: ConsentState, id: number) => ({
      id,
      body: `${consentMarker}${JSON.stringify(state)}\n\nWritten by Spur · requester`,
      user: { login: "code[bot]" },
    });
    const rows = [
      scenario === "duplicate"
        ? { ...row(prior, 1), body: consentBody(prior, "requester") }
        : row(prior, 1),
    ];
    if (scenario === "hidden-revoke")
      rows.push(row({ ...candidate, generation: 1, challenge: "one" }, 2));
    if (scenario === "decision" || scenario === "challenge" || scenario === "renewal")
      rows.push(row(candidate, 2));
    const proposed =
      scenario === "renewal" ? { ...candidate, generation: 3, challenge: "three" } : candidate;
    vi.spyOn(app, "history").mockImplementation(async () => rows);
    const request = vi.spyOn(app, "request").mockImplementation(async (_path, method, payload) => {
      if (method === "POST") {
        const posted = {
          id: rows.length + 1,
          body: (payload as { body: string }).body,
          user: { login: "code[bot]" },
        };
        rows.push(posted);
        return posted;
      }
      return rows.at(-1);
    });
    if (["decision", "challenge", "hidden-revoke", "foreign-authority"].includes(scenario)) {
      await expect(publishConsentState(app, proposed, "requester")).rejects.toThrow(
        scenario === "foreign-authority"
          ? "consent-authority-handoff-required"
          : "consent-conflict",
      );
      expect(request).not.toHaveBeenCalled();
    } else {
      await publishConsentState(app, proposed, "requester");
      expect(request.mock.calls.filter(([, method]) => method === "POST")).toHaveLength(
        scenario === "duplicate" ? 0 : 1,
      );
    }
  },
);
test("new/legacy lane envelopes preserve fields and hide delimiter/Unicode payload safely", () => {
  const value = { ...state, attempt: "close --> open <!-- <>& Ж" };
  const body = stateBody(value);
  expect(body).toMatch(/^Code review: pending — Reason:/);
  expect(readStateBody(body)).toEqual(value);
  expect(readStateBody(`${stateMarker}${JSON.stringify(value)}`)).toEqual(value);
  expect(body.match(/-->/g)).toHaveLength(1);
  expect(body.match(/Written by Spur · review-a/g)).toHaveLength(1);
  expect(
    readStateBody(body.replace("Code review: pending.", "Human text contradicts machine.")),
  ).toEqual(value);
});
test.each([
  "duplicate",
  "mixed",
  "version",
  "missing-close",
  "trailing-json",
  "literal-close",
  "oversize",
])("malformed reserved hidden %s is recognized and rejects", (fault) => {
  const body = stateBody(state);
  const damaged =
    fault === "duplicate"
      ? `${body}\n${body}`
      : fault === "mixed"
        ? `${stateMarker}${JSON.stringify(state)}\n${body}`
        : fault === "version"
          ? body.replace("state v1", "state v2")
          : fault === "missing-close"
            ? body.replace("\n-->", "")
            : fault === "trailing-json"
              ? body.replace("\n-->", "{}\n-->")
              : fault === "literal-close"
                ? body.replace('"attempt":"a"', '"attempt":"-->"')
                : `${body}${"Ж".repeat(150000)}`;
  expect(isStateBody(damaged)).toBe(true);
  expect(() => readStateBody(damaged)).toThrow();
});
test("hidden consent and legacy consent share reader, ordinary status/quotes never select evidence", () => {
  const value: ConsentState = {
    version: 1,
    repo: "owner/repo",
    pr: 5,
    task: "workspace",
    branch: "feature/example",
    baseBranch: "main",
    manifestDigest: "a".repeat(64),
    baselineDigest: "b".repeat(64),
    challenge: "--> <& Ж",
    decision: "approved",
    generation: 3,
  };
  expect(readConsentBody(consentBody(value, "requester"))).toEqual(value);
  expect(readConsentBody(`${consentMarker}${JSON.stringify(value)}`)).toEqual(value);
  expect(isConsentBody(consentBody(value))).toBe(true);
  expect(isStateBody("Code review: approved. Written by Spur · fixture")).toBe(false);
  expect(isStateBody("> Spur review state v1\n{}\n")).toBe(false);
  expect(() => stateBody({ ...state, attempt: "Ж".repeat(150000) })).toThrow();
  expect(() => readConsentBody(`${consentBody(value)}\n${stateBody(state)}`)).toThrow();
});
test.each(["indent", "tab", "split", "crlf"])(
  "damaged %s HTML opener keeps reserved intent but remains invalid",
  (damage) => {
    const opener =
      damage === "indent"
        ? "  <!-- "
        : damage === "tab"
          ? "\t<!-- "
          : damage === "split"
            ? "<!--\n"
            : " \t<!--\r\n";
    const lane = stateBody(state).replace("<!-- ", opener);
    expect(isStateBody(lane)).toBe(true);
    expect(() => readStateBody(lane)).toThrow();
    const value: ConsentState = {
      version: 1,
      repo: "owner/repo",
      pr: 5,
      task: "workspace",
      branch: "feature/example",
      baseBranch: "main",
      manifestDigest: "a".repeat(64),
      baselineDigest: "b".repeat(64),
      challenge: "fixture",
      decision: "revoked",
      generation: 2,
    };
    const consent = consentBody(value).replace("<!-- ", opener);
    expect(isConsentBody(consent)).toBe(true);
    expect(() => readConsentBody(consent)).toThrow();
    expect(isStateBody(`> ${opener}Spur review state v1\n{}`)).toBe(false);
    expect(isStateBody("Ordinary text quotes `<!-- Spur review state v1`.")).toBe(false);
  },
);

function assessmentFixture(after: string) {
  return parseAssessment({
    status: "required",
    manifest: {
      version: 1,
      repository: state.repo,
      baseBranch: "main",
      surfaces: [
        { kind: "CLI", id: "session send", before: ["old"], after: [after], constraints: [] },
      ],
    },
    dispositions: [
      {
        path: "src/send.ts",
        callers: ["CLI"],
        surfaceIds: ["session send"],
        evidence: ["fixture"],
      },
    ],
  });
}
const originalAssessment = assessmentFixture("original");
const replacementAssessment = assessmentFixture("corrected");
const { feedback: _feedback, ...pending } = state;
const approved: LaneState = {
  ...pending,
  status: "APPROVED",
  reviewId: 301,
  assessment: originalAssessment,
};
const authority = { appId: 31, actor: "code[bot]" };
const approval = {
  ...authority,
  repo: approved.repo,
  pr: approved.pr,
  lane: approved.lane,
  session: approved.session,
  attempt: approved.attempt,
  H: approved.H,
  B: approved.B,
  reviewId: 301,
  verdict: "APPROVED" as const,
  contractDigest: "1".repeat(64),
  evidenceDigest: approved.evidenceDigest,
};
const binding: CurrentLaneAssessmentBinding = {
  ...approval,
  baseBranch: "main",
  changedPaths: ["src/send.ts"],
};
const comment = (id: number, body: string) => ({ id, body, ...authority });
const original = comment(100, stateBody(approved));
const bodyDigest = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");
const correctionPayload: Omit<LaneAssessmentCorrection, "correctionDigest"> = {
  version: 2,
  kind: "assessment-correction",
  repo: approval.repo,
  pr: approval.pr,
  lane: approval.lane,
  session: approval.session,
  attempt: approval.attempt,
  H: approval.H,
  B: approval.B,
  appId: approval.appId,
  actor: approval.actor,
  reviewId: approval.reviewId,
  verdict: approval.verdict,
  contractDigest: approval.contractDigest,
  evidenceDigest: approval.evidenceDigest,
  originalCommentId: original.id,
  originalBodyDigest: bodyDigest(original.body),
  oldAssessmentDigest: digest(originalAssessment),
  assessment: replacementAssessment,
};
const correctionDigest = (payload: typeof correctionPayload) =>
  digest(["Spur review assessment correction v2", payload]);
function correctionBody(patch: Partial<LaneAssessmentCorrection> = {}) {
  const { correctionDigest: providedDigest, ...fields } = patch;
  const payload = { ...correctionPayload, ...fields };
  return `Assessment corrected.\n\n<!-- ${assessmentCorrectionMarker}${JSON.stringify({
    ...payload,
    correctionDigest: providedDigest ?? correctionDigest(payload),
  })}\n-->\n\nWritten by Spur · review-a`;
}
const correction = comment(200, correctionBody());
function history(
  comments: readonly (typeof original)[],
  proofs: Partial<
    Pick<
      Extract<LaneAssessmentHistory, { status: "complete-stable" }>,
      "historicalApprovals" | "knownCorrections"
    >
  > = {},
): LaneAssessmentHistory {
  return {
    status: "complete-stable",
    comments,
    historicalApprovals: [],
    knownCorrections: [],
    ...proofs,
  };
}

test("decodes only v2 correction with its canonical, versioned digest", () => {
  expect(isStateBody(correction.body)).toBe(true);
  expect(() => readStateBody(correction.body)).toThrow("invalid-lane-state");
  expect(() => readAssessmentCorrectionBody(original.body)).toThrow(
    "invalid-assessment-correction",
  );
  const parsed = readAssessmentCorrectionBody(correction.body);
  expect(parsed).toEqual({
    ...correctionPayload,
    correctionDigest: correctionDigest(correctionPayload),
  });
  const reordered = {
    ...parsed,
    assessment: {
      ...parsed.assessment,
      dispositions: [{ ...parsed.assessment.dispositions[0], callers: ["CLI", "CLI"] }],
    },
  };
  expect(
    readAssessmentCorrectionBody(`${assessmentCorrectionMarker}${JSON.stringify(reordered)}`),
  ).toEqual(parsed);
});

test.each([
  { version: 1 },
  { kind: "protected-consent" },
  { challenge: "unsolicited" },
  { verdict: "CHANGES_REQUESTED" },
  { verdict: "DISMISSED" },
  { assessment: { ...replacementAssessment, status: "unknown" } },
  { assessment: { ...replacementAssessment, status: "N/A" } },
  { correctionDigest: digest(correctionPayload) },
])("rejects a v2 correction with malformed fields %j", (patch) => {
  const value = {
    ...correctionPayload,
    correctionDigest: correctionDigest(correctionPayload),
    ...patch,
  };
  expect(() =>
    readAssessmentCorrectionBody(`${assessmentCorrectionMarker}${JSON.stringify(value)}`),
  ).toThrow("invalid-assessment-correction");
});

test("selects legacy evidence without a correction and retains it as history after correction", () => {
  expect(resolveLaneAssessment(binding, history([original]))).toEqual({
    original: { id: original.id, bodyDigest: bodyDigest(original.body), state: approved },
    assessment: originalAssessment,
    correction: null,
    hasCorrectionHistory: false,
    observedCorrections: [],
  });
  expect(
    resolveLaneAssessment(
      binding,
      history([correction, original, { ...correction }, { ...original }]),
    ),
  ).toEqual({
    original: { id: original.id, bodyDigest: bodyDigest(original.body), state: approved },
    assessment: replacementAssessment,
    correction: { id: correction.id, digest: correctionDigest(correctionPayload) },
    hasCorrectionHistory: true,
    observedCorrections: [{ id: correction.id, bodyDigest: bodyDigest(correction.body) }],
  });
});

test.each([
  "H",
  "B",
  "attempt",
  "session",
  "reviewId",
  "contractDigest",
  "evidenceDigest",
  "verdict",
] as const)("refuses stale current native binding %s", (key) => {
  const changed = {
    H: "9".repeat(40),
    B: "9".repeat(40),
    attempt: "attempt-b",
    session: "review-b",
    reviewId: 999,
    contractDigest: "9".repeat(64),
    evidenceDigest: "9".repeat(64),
    verdict: "DISMISSED",
  };
  expect(() =>
    resolveLaneAssessment({ ...binding, [key]: changed[key] }, history([original, correction])),
  ).toThrow("stale-lane-assessment");
});

test.each([
  { originalCommentId: 99 },
  { originalBodyDigest: "7".repeat(64) },
  { oldAssessmentDigest: digest(originalAssessment.manifest) },
  { H: "7".repeat(40) },
  { B: "7".repeat(40) },
  { session: "review-other" },
  { attempt: "attempt-other" },
  { reviewId: 777 },
  { evidenceDigest: "7".repeat(64) },
])("rejects a false parent binding %j even when the correction has a valid digest", (patch) => {
  expect(() =>
    resolveLaneAssessment(binding, history([original, comment(200, correctionBody(patch))])),
  ).toThrow("lane-assessment-original-mismatch");
});

test("rejects altered original body bytes despite an equal parsed assessment", () => {
  const changed = {
    ...original,
    body: original.body.replace("Code review", "Verified code review"),
  };
  expect(readStateBody(changed.body)).toEqual(readStateBody(original.body));
  expect(() => resolveLaneAssessment(binding, history([changed, correction]))).toThrow(
    "lane-assessment-original-mismatch",
  );
});

test.each([
  ["identical", correction.body],
  ["divergent", correctionBody({ assessment: assessmentFixture("divergent") })],
])("rejects %s sibling correction with a distinct physical ID", (_kind, body) => {
  expect(() =>
    resolveLaneAssessment(binding, history([comment(201, body), original, correction])),
  ).toThrow("lane-assessment-correction-conflict");
});

test.each([
  ["identical", original.body],
  ["changed payload", stateBody({ ...approved, assessment: assessmentFixture("rewrite") })],
])("a later v1 with %s cannot mask the correction", (_kind, body) => {
  expect(() =>
    resolveLaneAssessment(binding, history([original, correction, comment(300, body)])),
  ).toThrow("lane-assessment-correction-conflict");
});

test("only an older matching PENDING observation is compatible with a corrected final attempt", () => {
  expect(
    resolveLaneAssessment(binding, history([original, comment(90, stateBody(state)), correction]))
      .assessment,
  ).toEqual(replacementAssessment);
  for (const alternate of [
    stateBody({ ...state, session: "review-other" }),
    stateBody({ ...approved, reviewId: 999 }),
    stateBody({ ...approved, H: "7".repeat(40) }),
    original.body,
  ]) {
    expect(() =>
      resolveLaneAssessment(binding, history([original, comment(90, alternate), correction])),
    ).toThrow("lane-assessment-correction-conflict");
  }
});

test.each([{ body: "different bytes" }, { actor: "other[bot]" }, { appId: 999 }])(
  "rejects conflicting observations of the same physical comment %j",
  (patch) => {
    expect(() =>
      resolveLaneAssessment(binding, history([original, correction, { ...correction, ...patch }])),
    ).toThrow("lane-assessment-history-conflict");
  },
);

test.each([
  ["bad-body", { body: `${assessmentCorrectionMarker}{bad` }],
  ["unsupported-version", { body: correction.body.replace("state v2", "state v3") }],
  ["authenticated-wrong-actor", { actor: "other[bot]" }],
  ["authenticated-wrong-app", { appId: 999 }],
  ["claimed-wrong-app", { body: correctionBody({ appId: 999 }) }],
  ["claimed-wrong-lane", { body: correctionBody({ lane: "browser" }) }],
  ["claimed-wrong-PR", { body: correctionBody({ pr: 321 }) }],
] as const)("closes on invalid authenticated evidence %s", (_kind, patch) => {
  expect(() =>
    resolveLaneAssessment(
      binding,
      history([original, correction, { ...correction, id: 300, ...patch }]),
    ),
  ).toThrow();
});

test.each(["incomplete", "unstable"] as const)("refuses %s history", (status) => {
  expect(() => resolveLaneAssessment(binding, { status })).toThrow(
    "lane-assessment-history-unverified",
  );
});

test("retains valid superseded correction history without using it to attest a new native attempt", () => {
  const v1 = { ...approved, H: "5".repeat(40), attempt: "attempt-next", reviewId: 302 };
  const current = {
    ...binding,
    H: v1.H,
    attempt: v1.attempt,
    reviewId: v1.reviewId,
    changedPaths: ["src/different.ts"],
  };
  const next = comment(300, stateBody(v1));
  const knownCorrections = [{ id: correction.id, bodyDigest: bodyDigest(correction.body) }];
  expect(
    resolveLaneAssessment(
      current,
      history([next, correction, original], {
        historicalApprovals: [approval],
        knownCorrections,
      }),
    ),
  ).toMatchObject({
    original: { id: next.id, state: v1 },
    assessment: originalAssessment,
    correction: null,
    hasCorrectionHistory: true,
    observedCorrections: knownCorrections,
  });
  expect(() => resolveLaneAssessment(current, history([next, correction, original]))).toThrow(
    "stale-lane-assessment",
  );
  expect(() =>
    resolveLaneAssessment(current, history([next, original], { knownCorrections })),
  ).toThrow("lane-assessment-history-unverified");
  expect(() =>
    resolveLaneAssessment(
      current,
      history([original, { ...next, id: 150 }, correction], {
        historicalApprovals: [approval],
      }),
    ),
  ).toThrow("lane-assessment-original-mismatch");
  expect(() =>
    resolveLaneAssessment(
      current,
      history([original, correction, next], {
        historicalApprovals: [{ ...approval, appId: 99, actor: "old[bot]" }],
      }),
    ),
  ).toThrow("lane-assessment-author-mismatch");
  expect(() =>
    resolveLaneAssessment(
      current,
      history([original, correction, next], {
        historicalApprovals: [approval, { ...approval, contractDigest: "9".repeat(64) }],
      }),
    ),
  ).toThrow("stale-lane-assessment");
});

test("reconciliation refuses replacement of an already observed correction's physical bytes", () => {
  const knownCorrections = [{ id: correction.id, bodyDigest: bodyDigest(correction.body) }];
  const edited = {
    ...correction,
    body: correctionBody({ assessment: assessmentFixture("new edit") }),
  };
  expect(() =>
    resolveLaneAssessment(binding, history([original, edited], { knownCorrections })),
  ).toThrow("lane-assessment-history-unverified");
});

test.each([
  { paths: [] },
  { paths: ["another.ts"] },
  { paths: ["src/send.ts", "extra.ts"] },
  { paths: ["src/send.ts", "src/send.ts"] },
])("the replacement must cover all and only current changed paths $paths", ({ paths }) => {
  expect(() =>
    resolveLaneAssessment({ ...binding, changedPaths: paths }, history([original, correction])),
  ).toThrow("lane-assessment-coverage-mismatch");
});
