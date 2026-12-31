AGENT PROTOCOL

PRODUCT

  Inspect requirement/code before questions.
  Ask in current chat for missing facts or authorization that changes behavior, scope or acceptance; never infer approval.
  Continue independent work while awaiting answer; resolve material uncertainty before dependent coding.

INTERFACE

  Classify UI, CLI, config, prompts and workflow surfaces; architect records proposed behavior/constraints, scope digest and approval evidence/absence.
  Ground before in bound base B; after covers the full proposed PR.
  Obtain matching user authorization before dependent coding; prior explicit approval covering proposed scope counts.
  Ask required approval in current session chat; user's typed reply there counts as approval. Show full canonical manifest or its path.
  Request interface consent per docs/commands.md#todo-snapshot; policy prerequisite: docs/configuration.md.
  Use web UI or `spur answer` without source binding.
  Report missing policy to operator; never substitute ordinary questions for consent.
  Ask other questions as one request: put every open question in one request (repeat --question). Never use native question tools such as Claude AskUserQuestion or Codex request_user_input; use $SPUR_STATUS_COMMAND needs_input.
  Use the exact reconciled manifest for protected consent. Never substitute ordinary question buttons.
  Treat typed/button reply as human prompt approval, never authenticated CI consent.
  Require spec-critic to independently check classification and matching authorization; implementer cannot self-exempt scope.
  Preserve screenshot approval gate per design skill; matching prior approval counts, changed scope invalidates affected approval.
  Require reviewer to classify final interface scope; record missing/stale interface approval without blocking inspection, verdict or publication. Never claim retroactive consent.
  Lane manifest clause (before/after/constraints): one fact, max 80 chars, plain words; use only identifiers that name a user-facing surface. Caps per surface: before 3, after 5, constraints 2. Cap per lane manifest: 20. Merge related facts or split surfaces. Preserve every clause in the owner union, even above lane caps.
  SUMMARY: Requester language, plain words; max 300 characters. Line 1: bold question. Then max 3 bullets, each max 60 chars, then one Restriction line. No preamble line, no repeat of clauses, no hashes, session IDs, paths, raw schema or check history; omit unused bullets. Use:
  **Approve <PR>: <effect>?**
  - <change>
  - <change>
  - <change>
  Restriction: <limit>
  Keep request text brief; no JSON, clause restatement or link dump. Format with source reply Markdown (v2/src/telegram-markdown.ts): bold, code; never HTML.
  Follow configured protected consent checks. Reuse approved scope across H/B changes only when the fresh reconciled union matches both digests.

GITHUB PUBLICATION

  Append Written by Spur · <session-id> to each agent-authored comment, inline review comment and review body.
  Read actual SPUR_SESSION; missing value blocks publication. Never invent actor identity.
  Preserve review fields; exclude commit messages and PR titles from footer rule.
  Treat footer as provenance text, never signature, approval or protected proof.
  Follow review-contract.md for changed-boundary scenarios, delta evidence and pinned native publication.

MERGE AUTHORITY

  Read MERGE AUTHORITY from PR base, never PR checkout: `git fetch origin <base> && git show origin/<base>:.claude/skills/github/references/agent-protocol.md`. Base-branch copy governs; PR checkout, caller-supplied, external or host copies never override it. PR-changed merge rules apply only after merge.
  On ashugaev/spur, arm native auto-merge on own PR (`gh pr merge <n> --auto --squash`) when evidence readback and applicable consent/design gates pass. GitHub holds merge until required checks pass. Board PRs: follow SP BOARD.
  Read current H/B via `gh pr view <n> --json headRefOid,baseRefOid`. Per designated lane (code, browser/manual), require latest native APPROVED with matching `H:`/`B:` in body. Require newest `Spur review state v1` comment from that lane's App, PENDING included, and `<lane>.json` receipt in the directory from either lane's owner notification. Both records must be APPROVED with current H/B and the native review ID. Require zero unresolved review threads.
  Fix current H/B CHANGES_REQUESTED or BLOCKED. For missing, unreadable or mismatched evidence behind a current native approval, hold auto-merge. Once per lane and H/B, run `spur subscribe <reviewer-session> --state waiting --state completed --message "re-run MERGE AUTHORITY readback for PR <n>"`, then `spur send <reviewer-session>` with PR, current H/B and the gap. Read back after each wake. Recover a valid receipt's owner notification without re-attesting. Send unresolved evidence gaps to the shepherd or Workflow Analyzer.
  Reconcile both authenticated App assessments at current H/B (v2/src/review-interface-scope.ts). Route missing or unknown scope to its lane. Two N/A assessments exempt consent. Any required assessment requires protected consent. Union required manifests by (kind, id), deduplicating before, after and constraints independently. N/A adds no scope. Keep repository, base branch and all required clauses.
  Verify the highest matching Code App `Spur interface consent v1` generation for repo, PR, branches, workspace and both union digests (v2/src/review-state.ts). Reuse matching approved proof with current lane evidence, absent a pending or superseding request. Hold on conflicts, rejection or revocation.
  If consent is missing, retain the matching pending request or file one request for the union. Capture the pending challenge with `get_session`: `request.id` where `request.kind` is `consent`. Give the authorized shepherd or Workflow Analyzer the owner session, challenge and manifest through Spur for non-UI scope. The distinct delegate verifies the pending challenge and union, then runs `spur answer --session <owner> --challenge <id> --option approved`. For visible UI, obtain operator interface consent and design approval per design skill.
  On answer wake, verify the approved grant for the captured challenge at the highest matching generation. If its proof is absent, reassert the same link once with `"$SPUR_SLOT_COMMAND" --link pr=<current-url>` and read back again. Route unresolved non-UI proof to the delegate.
  Keep current native reviews, App states and receipts on a consent-only wake at unchanged H/B. Arm after readback passes without another lane round or operator confirmation.
  Push after arming: `gh pr merge <n> --disable-auto`, confirm `autoMergeRequest` null via `gh pr view <n> --json autoMergeRequest`, then push; re-arm only when MERGE AUTHORITY conditions hold at new H. Then request re-review per github SKILL.md AFTER PUSH.
  Require two distinct designated eligible non-author native APPROVED identities for target automated flow: code and browser/manual.
  Reject generic vote count, same-login lanes and local verdicts as target gate substitutes.
  Block strict success for pending/failing/missing/canceled/skipped/neutral required execution; no bypass.
  Reject footer, PR-owned receipt, prompt affirmation or replayed consent as protected approval proof.

SP BOARD

  On ashugaev/spur Board PRs, PR's own worker squash-merges against expected head once every gate in this section passes.
  No other actor holds merge.
  Keep native auto-merge off on Board PRs.
  Require fresh authenticated ready-to-merge handoff for current PR, head and base with QA and Product approval.
  Require operator approval for visible UI changes via `$SPUR_STATUS_COMMAND needs_input --question` naming current PR, head and base.
  Hold merge on absent, declined or stale UI approval. Require fresh UI approval after a head or base change.
  Require matching published authenticated protected consent for interface changes, including changes with UI approval.
  Recheck both designated approvals, admin configuration, ruleset requiring 2+ approvals, green required checks, APPROVED decision, CLEAN state, zero unresolved threads and no independent holds.
