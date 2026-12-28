"""Exercise the worker scripts with offline GitHub responses."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / ".agents/skills/pr-comments-fix/scripts"
SP = "ashugaev/spur"


def comment(number, login, body, bot=False):
    return dict(databaseId=number, author=dict(login=login, __typename="Bot" if bot else "User"),
                viewerDidAuthor=False, path="file", line=1, body=body, diffHunk="")


def page(*comments, resolved=False, repo=SP, thread="T1"):
    node = dict(id=thread, isResolved=resolved, comments=dict(totalCount=len(comments), nodes=comments))
    connection = dict(totalCount=1, nodes=[node], pageInfo=dict(hasNextPage=False))
    pr = dict(number=7, author=dict(login="owner"), reviewThreads=connection)
    return dict(data=dict(repository=dict(nameWithOwner=repo, pullRequest=pr)))


SPUR = comment(1, "reviewer", "Issue\n\nWritten by Spur · session", True)
HUMAN = comment(1, "human", "Issue")
FIX = comment(2, "owner", "Fixed in abc1234.")
VERIFIED = comment(3, "reviewer", "Verified in abc1234.", True)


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
        echo "$PAGES"
    fi ;;
  *) exit 3 ;;
esac
""")
        gh.chmod(0o700)

    def invoke(self, pages, script="verify-replies", *args, resolved_id="T1"):
        result = dict(data=dict(resolveReviewThread=dict(thread=dict(id=resolved_id, isResolved=True))))
        env = dict(os.environ, PATH=f"{self.directory}:{os.environ['PATH']}",
                   PAGES=json.dumps(pages), MUTATION=json.dumps(result), WRITES=str(self.writes))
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
        self.assertEqual(self.invoke(pages, "resolve-thread", "T1", "3").returncode, 0)
        closed = [page(SPUR, FIX, VERIFIED, resolved=True)]
        self.assertEqual(self.invoke(closed, "resolve-thread", "T1", "3").returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["mutation"])

    def test_stale_missing_or_unanswered_never_mutates(self):
        objection = comment(4, "human", "This still fails.")
        for data in (page(SPUR, FIX, objection), page(HUMAN), page(SPUR, VERIFIED), page(HUMAN, FIX, thread="T2")):
            self.assertNotEqual(self.invoke([data], "resolve-thread", "T1", "2").returncode, 0)
        disputed = [page(SPUR, FIX, objection)]
        self.assertNotEqual(self.invoke(disputed, "resolve-thread", "T1", "4").returncode, 0)
        self.assertNotEqual(self.invoke([page(SPUR, FIX, objection, VERIFIED)], "resolve-thread", "T1", "3").returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_full_comment_ids_and_missing_ids(self):
        missing = [page(SPUR, comment(None, "owner", "Fixed."))]
        self.assertNotEqual(self.invoke(missing, "resolve-thread", "T1", "None").returncode, 0)
        self.assertFalse(self.writes.exists())
        reply = comment("5067563276", "owner", "Fixed.")
        self.assertEqual(self.invoke([page(HUMAN, reply)], "resolve-thread", "T1", "5067563276").returncode, 0)

    def test_wrong_receipt_fails_without_replay(self):
        result = self.invoke([page(HUMAN, FIX)], "resolve-thread", "T1", "2", resolved_id="T2")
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
