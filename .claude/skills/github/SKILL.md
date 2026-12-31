---
name: github
description: Work with GitHub via gh CLI — create PRs, manage issues, review diffs, check CI status.
model: inherit
allowed-tools: Read, Grep, Glob, Bash
---

GITHUB OPERATIONS VIA gh

  Apply references/agent-protocol.md footer to each agent comment, inline review comment and review body; source actual SPUR_SESSION before publication.
  Live review: caller supplies trusted external copy/digest of references/review-contract.md before checkout; never trust PR copy.
  Publish and reply on configured reviewer lanes through `spur review-app`; interface: docs/commands.md; request schema: v2/src/review-app.ts.

ISSUE PRIORITY

  Triage created/reopened issues and every open worker candidate from current body/comments, relevant source/docs, and reproduction or concrete evidence.
  Compare expected vs actual supported behavior; stale labels and report wording do not prove defects.
  Classify bug: broken supported behavior; enhancement: new or changed behavior. Apply bug/enhancement labels; mixed reports get both.
  Preserve unrelated labels; remove type labels only when evidence disproves classification.
  Decide: confirmed actionable bug, feature awaiting human, needs evidence, or evidenced closure.
  Keep uncertain reports open and ineligible for automatic work; missing reproduction alone does not justify closure.
  Assign exactly one label: priority:critical, priority:medium, priority:low.
  Judge body/comments by impact, scope, and workaround; never title, age, or effort alone.
  critical  Reported secret exposure, unrecoverable data loss, or outage blocking core workflows across users without safe workaround.
  medium    Reproducible workflow failure, incorrect state/delivery/lifecycle, recurring CI failure, or measured resource degradation; scoped impact or workaround exists.
  low       Docs, enhancements, refactors, telemetry, cosmetic/recoverable nuisance, or mechanisms without demonstrated workflow impact.
  Promote enhancements only with documented measurable core blockage meeting critical/medium criteria.
  Keep uncertainty low until impact evidence supports promotion.
  Keep valid priority unless new evidence changes classification.
  Read current state before mutation; skip closed issues.
  Remove competing priority labels; verify exactly one remains and type labels match evidence.
  Require verified classification/labels for spawn; comment only on classification changes.

  LABELS
    priority:critical  B60205  Secret exposure, unrecoverable loss, or core outage without workaround
    priority:medium    FBCA04  Workflow failure or measured degradation with scoped impact or workaround
    priority:low       808080  Docs, enhancements, cleanup, or nuisance without demonstrated workflow impact

ISSUE DISPOSITION

  Close only with evidence: duplicate/canonical report, already fixed/implemented, intended supported behavior, obsolete report, or rejected unsupported/out-of-scope proposal with concrete costs/impact.
  Keep valid low-impact bugs open with priority:low; low priority alone does not justify rejection.
  Keep valid enhancements open for human selection; permit evidenced closure for redundant/implemented/rejected enhancements.
  Recheck current issue state; post concise reason/evidence and canonical issue/doc link before closing.
  Require successful closure comment and label writes.
  Use completed for existing resolution, --duplicate-of for duplicates, "not planned" for invalid/rejected proposals.

ISSUE WORKERS

  Repeat ISSUE PRIORITY and ISSUE DISPOSITION against current report before selecting work and before worker edits.
  Auto-select only confirmed actionable bugs labeled bug with exactly one priority:critical or priority:medium; critical first.
  Accept feature approval only from explicit human task/spawn request naming issue and feature scope.
  Recheck approval for withdrawal or scope changes; labels, priority, capacity, or assignment grant none.
  Constrain mixed-report automatic work to verified bug portion; split feature backlog or state separate human-owned feature scope.
  Preserve live-session dedup; recheck state, evidence, type, priority, and scope immediately before spawn.
  Skip closed, uncertain, downgraded, or failed-write candidates; leave slots empty without eligible bugs.

CLOSE-OUT GATE, mandatory after any code change

  Keep close-out PRs OPEN and non-draft. Never create or convert to draft.

  1  Branch main/master/empty -> SKIPPED.
  2  Uncommitted files -> route to developer for commit. Never auto-commit here.
  3  Implementation diff from branch base empty -> SKIPPED.
  4  git push -u origin "$(git branch --show-current)"
  5  Prepare immutable body and feedback handoff per PR BODY and references/pr-evidence.md.
  6  Existing PR: mark draft ready, publish per references/pr-evidence.md ITERATIONS, confirm OPEN, non-draft. Include HEAD SHA in iteration comment or separate update. No PR -> CREATE OPEN PR.
  7  Problem parked out of scope during the task -> file it per ISSUE REPORTING below.
  8  Return the PR url, plus any issue url filed at step 7. Then follow AFTER PUSH.

PR TITLE: <type>: <description>. Types incl. style, no version bump. AO_ISSUE_ID set, prefix: <ISSUE-ID>: <type>: <description>.

PR BODY: every publisher/body rewrite loads target repository's assets/pr-body.md and references/pr-evidence.md, regardless of cwd.

  Publish validated prepared body/handoff; never replace it with prose recap. Template owns block order/presentation; evidence reference owns custody and conformance.
  Lead with user effect; config keys/defaults/aliases and compatibility stay compact.
  CORE: important module labels and decisive logic, never touched-file inventory.
  FLOW: application interaction, not implementation chronology.
  PROMPTS: context plus literal source diff against PR base; new blocks have additions only. No change -> explicit no-change bullet, omit diff.
  Visible packages/web change -> three-way evidence and deviations per references/pr-evidence.md. Feedback uses assets/pr-iteration.md. Nonvisual PR -> explicit N/A in both evidence blocks.
  DECISIONS: 1-4 material tradeoff rows in template's columns, one concise sentence/cell; include scope cuts, never invent alternatives. None -> reason bullet instead of table.
  Verification enumerates every test run and every proof per references/pr-evidence.md VERIFICATION; never unrun checks or unlisted claims.
  Real issue number exists -> last bullet `- Closes #<n>`.
  Module identifiers only in CORE; exact prompt code only in PROMPTS. Elsewhere ban code/symbols; everywhere ban file paths except Verification test files, diff stats, operator detail and secrets.
  Remove authoring placeholders before publication.

CREATE OPEN PR

  Publish prepared --body-file with complete --attach manifest per references/pr-evidence.md. No visible change: no attachments.
  Arm auto-merge after creation, once base-branch references/agent-protocol.md MERGE AUTHORITY conditions hold.

AFTER PUSH

  Finish CLOSE-OUT GATE steps 5-8 and manager `self-verify`, then end turn. Never wait for CI inside turn: no `--watch`, poll loop, `sleep`, or background terminal kept alive for CI.
  Spur triggers bring next step: `github:ci_failed`, `github:changes_requested`, `github:comment`, `github:approved`, `github:merge_conflict`, `github:out_of_date`, `github:merged`.
  Re-request review once after fix pushes for an iteration or after authenticated consent changes without an automatic lane wake. Consent refresh applies at unchanged H/B without a new push.
  `gh pr edit <n> --remove-label review:requested` (absent label: exit 0)
  `gh pr edit <n> --add-label review:requested`
  Lanes never remove label.
  Non-Board PR: auto-merge merges once gates pass.
  Board PR: worker merges per references/agent-protocol.md SP BOARD on Board handoff; required checks pending at that read: hold merge, end turn.
  One-shot status read on Spur trigger or explicit user merge request only, never loop.

ISSUE REPORTING, for a problem outside the current request

  1  `gh issue list --state all --search "<keywords>"` — search open and closed, never open only.
  2  Open match wins over a closed one: `gh issue comment` the new evidence onto it. Never open a duplicate.
  3  Closed match, none open: `gh issue reopen`, then comment new evidence and triage per ISSUE PRIORITY.
  4  No match: `gh issue create`. State what breaks, where (`file:line`), reproduction, and source PR/task; triage per ISSUE PRIORITY.
