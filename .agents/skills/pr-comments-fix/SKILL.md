---
name: pr-comments-fix
description: Fetch PR review comments, evaluate each critically, fix valid ones, reject wrong suggestions. Use when asked to check PR comments, fix review feedback, or handle PR review.
---

PR COMMENTS FIX

SCRIPTS, auto-detect repo and PR from current branch

  scripts/pr-info.sh                             PR number, title, URL, branch, state
  scripts/fetch-comments.sh                      review threads: thread_id, resolved status, diff hunks
  scripts/fetch-issue-comments.sh                issue-level, non-inline comments
  scripts/reply-comment.sh <comment_id> <body>   reply to inline comment
  scripts/resolve-thread.sh <thread_id> <last_comment_id>   resolve after checking latest reply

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

  3  Apply fixes. Minimal change, verify no regressions.

  4  Re-read thread and current head. Verify disposition against code and latest objections.
     Reuse existing worker reply. For missing answers, follow github/references/agent-protocol.md footer.
     bash .claude/skills/pr-comments-fix/scripts/reply-comment.sh COMMENT_ID "ANSWER_WITH_FOOTER"
     Read back reply and latest comment ID before resolving.
     On ashugaev/spur, PR worker closes every addressed thread, including human and Spur reviews.
     Handle "Verified in" updates without another reply. Reviewer App permissions and independent approvals stay unchanged.
     Elsewhere resolve only non-Spur bot threads.
     Leave unfixed findings, unanswered questions and outstanding human objections open.
     bash .claude/skills/pr-comments-fix/scripts/resolve-thread.sh THREAD_ID LAST_COMMENT_ID
     Unknown write outcome: reconcile live thread. Never replay an uncertain reply or resolution.

  5  bash .claude/skills/pr-comments-fix/scripts/verify-replies.sh
     Require worker replies and zero unresolved threads on ashugaev/spur. Report remaining blockers.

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
