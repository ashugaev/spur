"""Exercise the worker scripts with offline GitHub responses."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / ".agents/skills/pr-comments-fix/scripts"
SP = "ashugaev/spur"
HEAD = "a" * 40
BASE = "b" * 40


def comment(number, login, body, bot=False):
    return dict(databaseId=number, author=dict(login=login, __typename="Bot" if bot else "User"),
                path="file", line=1, body=body, diffHunk="")


def page(*comments, resolved=False, repo=SP, thread="T1", head=HEAD, base=BASE, state="OPEN",
         resolved_by=None):
    node = dict(id=thread, isResolved=resolved, resolvedBy=dict(login=resolved_by) if resolved_by else None,
                comments=dict(totalCount=len(comments), nodes=comments))
    connection = dict(totalCount=1, nodes=[node], pageInfo=dict(hasNextPage=False))
    pr = dict(number=7, state=state, headRefOid=head, baseRefOid=base,
              author=dict(login="owner"), reviewThreads=connection)
    return dict(data=dict(repository=dict(nameWithOwner=repo, pullRequest=pr)))


SPUR = comment(1, "reviewer", "Issue\n\nWritten by Spur · session", True)
HUMAN = comment(1, "human", "Issue")
FIX = comment(2, "owner", "Fixed in abc1234.")
VERIFIED = comment(3, "reviewer", f"Verified in {HEAD[:7]}.", True)
DELEGATED = comment(2, "maintainer", f"Fixed in {HEAD}.")


class Threads(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.writes = self.directory / "writes"
        gh = self.directory / "gh"
        gh.write_text("""#!/bin/bash
case "$1 $2" in
  'repo view') echo ashugaev/spur ;;
  'pr list') echo 7 ;;
  'api graphql')
    if [[ "$*" == *resolveReviewThread* ]]; then
        echo mutation >> "$WRITES"
        echo "$MUTATION"
    else
        [[ "$*" == *--paginate* && "$*" == *--slurp* ]] || exit 2
      if grep -qx mutation "$WRITES" 2>/dev/null; then
        echo "$AFTER_RESOLUTION"
      elif grep -qx reply "$WRITES" 2>/dev/null; then
        echo "$AFTER_REPLY"
      else
        echo "$PAGES"
      fi
    fi ;;
  'api repos/ashugaev/spur/pulls/7/comments/1/replies')
    echo reply >> "$WRITES"
    jq --arg body "${4#body=}" '.body = $body' <<< "$REPLY" ;;
  *) exit 3 ;;
esac
""")
        gh.chmod(0o700)
        spur = self.directory / "spur"
        spur.write_text("""#!/bin/bash
[[ "$*" == "comment-seen record 2" ]] || exit 3
echo seen >> "$WRITES"
if [[ "$SEEN_EXIT" != 0 ]]; then
    echo 'unknown project spur-shepherd' >&2
fi
exit "$SEEN_EXIT"
""")
        spur.chmod(0o700)

    def invoke(self, pages, script="verify-replies", *args, resolved_id="T1",
               after_reply=None, after_resolution=None, readback=True, reply_root=1, seen_exit=None):
        self.writes.unlink(missing_ok=True)
        replied = pages if after_reply is None else after_reply
        observed = json.loads(json.dumps(replied if after_resolution is None else after_resolution))
        for item in observed:
            for thread in item["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"]:
                if thread["id"] == resolved_id and readback:
                    thread["isResolved"] = True
        result = dict(data=dict(resolveReviewThread=dict(thread=dict(id=resolved_id, isResolved=True))))
        reply = dict(id=2, in_reply_to_id=reply_root, user=dict(login="maintainer"))
        env = dict(os.environ, PATH=f"{self.directory}:{os.environ['PATH']}", SPUR_PROJECT="",
                   PAGES=json.dumps(pages), MUTATION=json.dumps(result), WRITES=str(self.writes),
                   REPLY=json.dumps(reply), AFTER_REPLY=json.dumps(replied),
                   AFTER_RESOLUTION=json.dumps(observed))
        if seen_exit is not None:
            env.update(SPUR_PROJECT="spur-shepherd", SPUR_SESSION_TOOL_DIR=str(self.directory),
                       SEEN_EXIT=str(seen_exit))
        return subprocess.run(["bash", SCRIPTS / f"{script}.sh", *args], env=env, text=True,
                              capture_output=True, check=False)

    def test_all_reviewers_require_worker_reply_and_resolution(self):
        for opener in (SPUR, HUMAN, comment(1, "other", "bot", True)):
            self.assertNotEqual(self.invoke([page(opener, FIX)]).returncode, 0)
            self.assertNotEqual(self.invoke([page(opener, VERIFIED, resolved=True)]).returncode, 0)
            self.assertEqual(self.invoke([page(opener, FIX, resolved=True)]).returncode, 0)
        self.assertEqual(self.invoke([page(SPUR, FIX, VERIFIED, resolved=True)]).returncode, 0)

    def test_other_repositories_keep_bot_only_rule(self):
        self.assertEqual(self.invoke([page(SPUR, FIX, repo="other/repo")]).returncode, 0)
        self.assertEqual(self.invoke([page(HUMAN, FIX, repo="other/repo")]).returncode, 0)
        self.assertNotEqual(self.invoke([page(comment(1, "bot", "Issue", True), FIX,
                                              repo="other/repo")]).returncode, 0)

    def test_reconcile_verified_without_another_reply_or_resolution(self):
        pages = [page(SPUR, FIX, VERIFIED)]
        self.assertIn("3 @reviewer: Verified", self.invoke(pages, "fetch-comments").stdout)
        self.assertEqual(self.invoke(pages, "resolve-thread", "T1", "3", HEAD, BASE).returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["mutation"])
        closed = [page(SPUR, FIX, VERIFIED, resolved=True)]
        self.assertEqual(self.invoke(closed, "resolve-thread", "T1", "3", HEAD, BASE).returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_closed_thread_has_worker_reply_even_when_other_comment_is_latest(self):
        thanks = comment(9, "reviewer", "Thanks, fixed.", True)
        closed = [page(SPUR, DELEGATED, thanks, resolved=True, resolved_by="reviewer")]
        self.assertNotEqual(self.invoke(closed).returncode, 0)
        self.assertEqual(self.invoke(closed, "verify-replies", "maintainer").returncode, 0)
        third_party = [page(
            SPUR, DELEGATED, comment(6, "second-reviewer", "Still broken."), thanks,
            resolved=True, resolved_by="reviewer",
        )]
        self.assertNotEqual(self.invoke(third_party, "verify-replies", "maintainer").returncode, 0)
        worker_closed = [page(SPUR, DELEGATED, thanks, resolved=True, resolved_by="maintainer")]
        self.assertNotEqual(self.invoke(worker_closed, "verify-replies", "maintainer").returncode, 0)
        verified = [page(SPUR, DELEGATED, VERIFIED, resolved=True, resolved_by="maintainer")]
        self.assertEqual(self.invoke(verified, "verify-replies", "maintainer").returncode, 0)
        open_thread = [page(SPUR, DELEGATED, thanks)]
        self.assertNotEqual(self.invoke(
            open_thread, "resolve-thread", "T1", "9", HEAD, BASE, "maintainer",
        ).returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_addressed_reply_resolves_automatically_and_checks_readback(self):
        args = ("reply-comment", "1", "1", HEAD, BASE, "Fixed.")
        pages = [page(HUMAN)]
        after = [page(HUMAN, DELEGATED)]
        result = self.invoke(pages, *args, after_reply=after)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("reply_id: 2\nworker: maintainer", result.stdout)
        self.assertIn("resolved: T1", result.stdout)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply", "mutation"])
        result = self.invoke(pages, *args, after_reply=after, readback=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("readback failed", result.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply", "mutation"])

    def test_discussion_reply_stays_open(self):
        result = self.invoke([page(HUMAN)], "reply-comment", "1", "1", HEAD, BASE,
                             "Question about reproduction.", "--discussion")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_merged_pr_accepts_only_a_revision_checked_discussion_reply(self):
        args = ("reply-comment", "1", "1", HEAD, BASE, "Follow-up issue filed.")
        merged = [page(HUMAN, state="MERGED")]
        self.assertNotEqual(self.invoke(merged, *args).returncode, 0)
        self.assertFalse(self.writes.exists())
        result = self.invoke(merged, *args, "--discussion")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])
        for changed in (
            page(HUMAN, state="MERGED", head="c" * 40),
            page(HUMAN, state="MERGED", base="d" * 40),
            page(HUMAN, FIX, state="MERGED"),
        ):
            self.assertNotEqual(self.invoke([changed], *args, "--discussion").returncode, 0)
            self.assertFalse(self.writes.exists())

    def test_resolution_readback_rejects_intervening_objection_on_closed_thread(self):
        closed_with_objection = [page(
            HUMAN, DELEGATED, comment(4, "human", "Still broken."),
            resolved=True, resolved_by="maintainer",
        )]
        result = self.invoke(
            [page(HUMAN)], "reply-comment", "1", "1", HEAD, BASE, "Fixed.",
            after_reply=[page(HUMAN, DELEGATED)],
            after_resolution=closed_with_objection,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("latest comment changed", result.stderr)
        self.assertIn("Resolution readback failed", result.stderr)
        self.assertNotIn("resolved: T1", result.stdout)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply", "mutation"])
        readiness = self.invoke(closed_with_objection, "verify-replies", "maintainer")
        self.assertNotEqual(readiness.returncode, 0)
        self.assertIn("RECONCILE LATER COMMENT", readiness.stderr)
        resolve = self.invoke(closed_with_objection, "resolve-thread", "T1", "4", HEAD, BASE,
                              "maintainer")
        self.assertNotEqual(resolve.returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_discussion_reply_to_resolved_thread_keeps_resolution(self):
        args = ("reply-comment", "1", "2", HEAD, BASE, "Follow-up issue filed.")
        for state in ("OPEN", "MERGED"):
            resolved = [page(HUMAN, FIX, resolved=True, state=state, resolved_by="owner")]
            self.assertNotEqual(self.invoke(resolved, *args).returncode, 0)
            self.assertFalse(self.writes.exists())
            self.assertEqual(self.invoke(resolved, *args, "--discussion").returncode, 0)
            self.assertEqual(self.writes.read_text().splitlines(), ["reply"])
            changed = [page(HUMAN, FIX, VERIFIED, resolved=True, state=state, resolved_by="owner")]
            self.assertNotEqual(self.invoke(changed, *args, "--discussion").returncode, 0)
            self.assertFalse(self.writes.exists())

    def test_seen_record_failure_does_not_change_the_github_result(self):
        args = ("reply-comment", "1", "1", HEAD, BASE, "Fixed.")
        pages = [page(HUMAN)]
        after = [page(HUMAN, DELEGATED)]
        result = self.invoke(pages, *args, after_reply=after, seen_exit=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("resolved: T1", result.stdout)
        self.assertIn("unknown project spur-shepherd", result.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply", "mutation", "seen"])

        result = self.invoke(pages, *args, after_reply=after, readback=False, seen_exit=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Resolution readback failed", result.stderr)
        self.assertIn("unknown project spur-shepherd", result.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply", "mutation", "seen"])

    def test_wrong_reply_receipt_never_resolves_or_retries(self):
        result = self.invoke([page(HUMAN)], "reply-comment", "1", "1", HEAD, BASE, "Fixed.",
                             after_reply=[page(HUMAN, DELEGATED)], reply_root=11)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_revision_drift_blocks_initial_write_and_resolution_after_reply(self):
        resolve = ("resolve-thread", "T1", "2", HEAD, BASE)
        reply = ("reply-comment", "1", "1", HEAD, BASE, "Fixed.")
        for drift in (dict(head="c" * 40), dict(base="d" * 40), dict(state="CLOSED")):
            self.assertNotEqual(self.invoke([page(HUMAN, FIX, **drift)], *resolve).returncode, 0)
            self.assertFalse(self.writes.exists())
            self.assertNotEqual(self.invoke([page(HUMAN, **drift)], *reply).returncode, 0)
            self.assertFalse(self.writes.exists())
            result = self.invoke([page(HUMAN)], *reply, after_reply=[page(HUMAN, DELEGATED, **drift)])
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_authenticated_reply_cannot_close_after_a_new_objection(self):
        result = self.invoke([page(HUMAN)], "reply-comment", "1", "1", HEAD, BASE, "Fixed.",
                             after_reply=[page(HUMAN, DELEGATED, comment(4, "human", "Still broken."))])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_stale_missing_or_unanswered_never_mutates(self):
        objection = comment(4, "human", "This still fails.")
        for data in (page(SPUR, FIX, objection), page(HUMAN), page(SPUR, VERIFIED), page(HUMAN, FIX, thread="T2")):
            self.assertNotEqual(self.invoke([data], "resolve-thread", "T1", "2", HEAD, BASE).returncode, 0)
        disputed = [page(SPUR, FIX, objection)]
        self.assertNotEqual(self.invoke(disputed, "resolve-thread", "T1", "4", HEAD, BASE).returncode, 0)
        self.assertNotEqual(self.invoke(
            [page(SPUR, FIX, objection, VERIFIED)], "resolve-thread", "T1", "3", HEAD, BASE,
        ).returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_full_comment_ids_and_missing_ids(self):
        missing = [page(SPUR, comment(None, "owner", "Fixed."))]
        self.assertNotEqual(self.invoke(missing, "resolve-thread", "T1", "None", HEAD, BASE).returncode, 0)
        self.assertFalse(self.writes.exists())
        reply = comment("5067563276", "owner", "Fixed.")
        self.assertEqual(self.invoke(
            [page(HUMAN, reply)], "resolve-thread", "T1", "5067563276", HEAD, BASE,
        ).returncode, 0)

    def test_wrong_receipt_fails_without_replay(self):
        result = self.invoke([page(HUMAN, FIX)], "resolve-thread", "T1", "2", HEAD, BASE, resolved_id="T2")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["mutation"])

    def test_pagination_and_truncation(self):
        pages = [page(SPUR, FIX, resolved=True), page(HUMAN, FIX, thread="T2")]
        for i, item in enumerate(pages):
            connection = item["data"]["repository"]["pullRequest"]["reviewThreads"]
            connection["totalCount"] = 2
            connection["pageInfo"]["hasNextPage"] = i == 0
        self.assertNotEqual(self.invoke(pages[:1]).returncode, 0)
        self.assertIn("T2", self.invoke(pages).stderr)
        connection["nodes"][0]["isResolved"] = True
        self.assertEqual(self.invoke(pages).returncode, 0)
        connection["nodes"][0]["comments"]["totalCount"] = 101
        self.assertNotEqual(self.invoke(pages).returncode, 0)


if __name__ == "__main__":
    unittest.main()
