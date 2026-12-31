---
name: pr-comments-fix
description: Fetch PR review comments, evaluate each critically, fix valid ones, reject wrong suggestions. Use when asked to check PR comments, fix review feedback, or handle PR review.
---

PR COMMENTS FIX

SCRIPTS, auto-detect repo and PR from current branch

  scripts/pr-info.sh                             PR number, title, URL, branch, state
  scripts/fetch-comments.sh                      review threads: thread_id, resolved status, diff hunks
  scripts/fetch-issue-comments.sh                issue-level, non-inline comments
  scripts/reply-comment.sh ROOT LAST_VERSION HEAD BASE BODY [--discussion]
  scripts/resolve-thread.sh THREAD LAST_VERSION HEAD BASE [WORKER]

WORKFLOW

  1  bash .claude/skills/pr-comments-fix/scripts/pr-info.sh
     bash .claude/skills/pr-comments-fix/scripts/fetch-comments.sh

  2  Evaluate each comment, read file + surrounding code. Classify:

       Valid bug                  fix it
       Valid concern, wrong fix   fix your way, explain
       Wrong/incorrect            skip with reasoning
       Stylistic nitpick          skip unless matches project rules
       Already fixed              skip, note it
       Valid, PR already merged   never fix here; file an issue per the `github` skill, reply with its link

  3  Apply fixes. Minimal change, verify no regressions. After pushing, request re-review per github SKILL.md AFTER PUSH.

  4  Re-read thread and current head. Verify disposition against code and latest objections.
     Use the inspected latest_comment ID:SHA256 from fetch-comments as LAST_VERSION. It binds the entire visible thread.
     bash .claude/skills/pr-comments-fix/scripts/reply-comment.sh ROOT LAST_VERSION HEAD BASE "ANSWER_WITH_FOOTER"
     Reply, resolve and verify in one command on addressed findings. On ashugaev/spur include human and Spur threads.
     The helper binds disposition to head, base and the inspected thread on the GitHub reply.
     Use --discussion for open questions, unresolved findings or merged PR follow-ups, including on resolved threads.
     Use an addressed reply to reconcile new feedback on a resolved thread in an open PR.
     Elsewhere only non-Spur bot threads auto-close.
     Reuse existing replies and handle "Verified in" updates without another reply:
     bash .claude/skills/pr-comments-fix/scripts/resolve-thread.sh THREAD LAST_VERSION HEAD BASE
     Use WORKER from an authenticated reply receipt for delegated replies.
     Reconcile unknown results from live threads before another write.

  5  bash .claude/skills/pr-comments-fix/scripts/verify-replies.sh
     Pass WORKER for delegated replies. Require worker replies and zero unresolved threads on ashugaev/spur.
     Reconcile later objections with an addressed reply or exact-head verification from the reviewer who raised them.
     The opener's exact-head verification can confirm an earlier unmarked worker reply.
     Keep valid dispositions on unchanged resolved histories across revision updates. Pin the current revision for writes.
     Keep reviewer acknowledgements of valid prior dispositions without clearing later objections.
     Replace edited worker replies or verifications with fresh evidence.
     Discussion replies leave objections pending. Resolver identity alone supplies no ordering.
     Preserve independent App review and approvals.

  6  Report:

       Fixed
         file:line   what was fixed
       Rejected
         file:line   why rejected

RULES

  - Never resolve a thread without replying, always explain what was done.
  - Never blindly apply suggestions, verify against codebase.
  - Bot/Copilot comments get extra scrutiny.
  - Suggestion breaks behavior -> reject it.
  - Prefer own fix over suggested one when a better approach exists.
  - Reply only inside the originating thread, never as a new top-level PR comment.
  - No follow-up, status, or summary comments on the main PR thread, no self-narration on own PRs.
  - Cover all items once in originating thread. Answer new objections without repeating earlier replies.
