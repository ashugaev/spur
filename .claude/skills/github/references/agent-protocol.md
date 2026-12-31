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
  Never use ordinary buttons as consent or rewrite/re-hash manifest.
  Treat typed/button reply as human prompt approval, never authenticated CI consent.
  Require spec-critic to independently check classification and matching authorization; implementer cannot self-exempt scope.
  Preserve screenshot approval gate per design skill; matching prior approval counts, changed scope invalidates affected approval.
  Require reviewer to classify final interface scope; record missing/stale interface approval without blocking inspection, verdict or publication. Never claim retroactive consent.
  Manifest clause (before/after/constraints): one fact, max 80 chars, plain words; no file path or code identifier unless it is the user-facing surface, e.g. a flag name. Caps: per surface before max 3, after max 5, constraints max 2; whole manifest max 20 clauses. Merge related facts into one clause. Full consented scope stays; too many clauses means raise a surface split, never drop scope.
  SUMMARY: Requester language, plain words; max 300 characters. Line 1: bold question. Then max 3 bullets, each max 60 chars, then one Restriction line. No preamble line, no repeat of clauses, no hashes, session IDs, paths, raw schema or check history; omit unused bullets. Use:
  **Approve <PR>: <effect>?**
  - <change>
  - <change>
  - <change>
  Restriction: <limit>
  Keep request text brief; no JSON, clause restatement or link dump. Format with source reply Markdown (v2/src/telegram-markdown.ts): bold, code; never HTML.
  Follow configured protected CI consent checks; retain approved semantics across internal edits only with fresh independent lane assessments.

GITHUB PUBLICATION

  Append Written by Spur · <session-id> to each agent-authored comment, inline review comment and review body.
  Read actual SPUR_SESSION; missing value blocks publication. Never invent actor identity.
  Preserve review fields; exclude commit messages and PR titles from footer rule.
  Treat footer as provenance text, never signature, approval or protected proof.
  Follow review-contract.md for changed-boundary scenarios, delta evidence and pinned native publication.

MERGE AUTHORITY

  Read MERGE AUTHORITY from PR base, never PR checkout: `git fetch origin <base> && git show origin/<base>:.claude/skills/github/references/agent-protocol.md`. Base-branch copy governs; PR checkout, caller-supplied, external or host copies never override it. PR-changed merge rules apply only after merge.
  On ashugaev/spur, PR worker enables native auto-merge on own PR (`gh pr merge <n> --auto --squash`) once both designated lanes (code, browser/manual) are native APPROVED at current H, evidence readback passes and no operator gate is pending. Native auto-merge and ruleset hold merge until required checks pass. Board PRs: follow SP BOARD.
  Evidence readback before arming: current H/B = `headRefOid`/`baseRefOid` from `gh pr view <n> --json headRefOid,baseRefOid`. Per designated lane: latest native review is APPROVED and its body `H:`/`B:` equal current H/B; newest `Spur review state v1` PR comment from that lane's App bot, PENDING included, has `status` APPROVED, `H`/`B` equal current H/B and `reviewId` equal that native review's id (v2/src/review-state.ts); receipt `<lane>.json` in the PR receipt directory named by any lane's owner notification for this PR (schema v2/src/review-app.ts) has the same `status`, `H`/`B` and `reviewId`. Zero unresolved review threads. No receipt path received or receipt unreadable: no arm; report to operator via `$SPUR_STATUS_COMMAND needs_input --question`. Lane readback fails while its native review is APPROVED (stale H/B, base moved, state comment PENDING/missing/mismatched, or receipt PENDING/mismatched): no arm; once per lane per H/B pair, `spur subscribe <reviewer-session> --state waiting --state completed --message "re-run MERGE AUTHORITY readback for PR <n>"`, then `spur send <reviewer-session>` current H/B handoff, then run readback once (docs/commands.md); rerun on each wake, arm when it passes. Handoff spent for the pair and readback still fails: `$SPUR_STATUS_COMMAND needs_input --question` to operator. CHANGES_REQUESTED/BLOCKED at current H/B (native review, state comment or receipt): fix flow, no handoff; at other H/B behind a current native APPROVED: mismatched, recovery above.
  Operator gates: interface consent (INTERFACE above), design approval for visible UI per design skill, critical change (high blast radius per shallow-scoring) needs operator yes via `$SPUR_STATUS_COMMAND needs_input --question`. Gate pending or declined: no auto-merge.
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
  Critical change (high blast radius per shallow-scoring) or UI change: merge only after operator yes via `$SPUR_STATUS_COMMAND needs_input --question` naming current PR, head and base.
  Hold merge on absent, declined or stale answer; head or base change requires a new yes.
  Operator yes adds to interface consent, never replaces it.
  Include interface changes with matching published authenticated protected consent.
  Recheck both designated approvals, admin configuration, ruleset requiring 2+ approvals, green required checks, APPROVED decision, CLEAN state, zero unresolved threads and no independent holds.
