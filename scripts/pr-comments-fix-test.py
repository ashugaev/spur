"""Exercise the worker scripts with offline GitHub responses."""

import hashlib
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


def version(*nodes):
    prefix = hashlib.sha256(b"").digest()
    for node in nodes:
        fields = (str(node["databaseId"]), node["author"]["login"], node["body"], node.get("lastEditedAt"))
        encoded = json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        prefix = hashlib.sha256(prefix + encoded).digest()
    return f"{nodes[-1]['databaseId']}:{prefix.hex()}"


def disposition(number, actor, *prior, kind="addressed", head=HEAD, base=BASE):
    last_id, digest = version(*prior).split(":")
    marker = (
        f"<!-- spur-review-disposition-v2 {kind} head={head} base={base} "
        f"root={prior[0]['databaseId']} prior={last_id} prior-thread={digest} -->"
    )
    return comment(number, actor, f"{marker}\n\nWorker response.")


class Threads(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.writes = self.directory / "writes"
        self.posted = self.directory / "posted"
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
      pages="$PAGES"
      if grep -qx mutation "$WRITES" 2>/dev/null; then
        pages="$AFTER_RESOLUTION"
      elif grep -qx reply "$WRITES" 2>/dev/null; then
        pages="$AFTER_REPLY"
      fi
      if grep -qx reply "$WRITES" 2>/dev/null; then
        jq --rawfile body "$POSTED" --arg id "$REPLY_ID" '
          .[].data.repository.pullRequest.reviewThreads.nodes[].comments.nodes[]
          |= (if (.databaseId | tostring) == $id then .body = $body else . end)
        ' <<< "$pages"
      else
        echo "$pages"
      fi
    fi ;;
  'api repos/ashugaev/spur/pulls/7/comments/1/replies')
    echo reply >> "$WRITES"
    printf '%s' "${4#body=}" > "$POSTED"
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
               after_reply=None, after_resolution=None, readback=True, reply_root=1, reply_id=2,
               seen_exit=None):
        self.writes.unlink(missing_ok=True)
        self.posted.unlink(missing_ok=True)
        replied = pages if after_reply is None else after_reply
        observed = json.loads(json.dumps(replied if after_resolution is None else after_resolution))
        for item in observed:
            for thread in item["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"]:
                if thread["id"] == resolved_id and readback:
                    thread["isResolved"] = True
        result = dict(data=dict(resolveReviewThread=dict(thread=dict(id=resolved_id, isResolved=True))))
        reply = dict(id=reply_id, in_reply_to_id=reply_root, user=dict(login="maintainer"))
        env = dict(os.environ, PATH=f"{self.directory}:{os.environ['PATH']}", SPUR_PROJECT="",
                   PAGES=json.dumps(pages), MUTATION=json.dumps(result), WRITES=str(self.writes),
                   REPLY=json.dumps(reply), AFTER_REPLY=json.dumps(replied),
                   AFTER_RESOLUTION=json.dumps(observed), POSTED=str(self.posted), REPLY_ID=str(reply_id))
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
        self.assertEqual(self.invoke(pages, "resolve-thread", "T1", version(SPUR, FIX, VERIFIED), HEAD, BASE).returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["mutation"])
        closed = [page(SPUR, FIX, VERIFIED, resolved=True)]
        self.assertEqual(self.invoke(closed, "resolve-thread", "T1", version(SPUR, FIX, VERIFIED), HEAD, BASE).returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_closed_thread_has_worker_reply_even_when_other_comment_is_latest(self):
        legacy = [page(SPUR, DELEGATED, resolved=True, resolved_by="reviewer")]
        self.assertNotEqual(self.invoke(legacy).returncode, 0)
        self.assertEqual(self.invoke(legacy, "verify-replies", "maintainer").returncode, 0)
        verified = [page(SPUR, DELEGATED, VERIFIED, resolved=True, resolved_by="maintainer")]
        self.assertEqual(self.invoke(verified, "verify-replies", "maintainer").returncode, 0)
        acknowledgment = comment(9, "reviewer", "Thanks, fixed.", True)
        open_thread = [page(SPUR, DELEGATED, acknowledgment)]
        self.assertNotEqual(self.invoke(
            open_thread, "resolve-thread", "T1", version(SPUR, DELEGATED, acknowledgment), HEAD, BASE, "maintainer",
        ).returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_opener_resolution_does_not_date_their_objection(self):
        objection = comment(4, "reviewer", "Still broken.", True)
        comments = [SPUR, DELEGATED, objection]
        resolved = dict(resolved=True, resolved_by="reviewer")
        late = self.invoke([page(*comments, **resolved)], "verify-replies", "maintainer")
        self.assertNotEqual(late.returncode, 0)
        self.assertIn("RECONCILE LATER COMMENT", late.stderr)
        self.assertFalse(self.writes.exists())
        followup = self.invoke([page(*comments, **resolved)], "reply-comment", "1", version(*comments), HEAD,
                               BASE, "Can you share repro steps?", "--discussion", reply_id=5)
        self.assertEqual(followup.returncode, 0, followup.stderr)
        self.assertIn("spur-review-disposition-v2 discussion", self.posted.read_text())
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])
        inquiry = comment(5, "maintainer", self.posted.read_text())
        pending = [page(*comments, inquiry, **resolved)]
        self.assertNotEqual(self.invoke(pending, "verify-replies", "maintainer").returncode, 0)
        self.assertNotEqual(self.invoke(pending, "resolve-thread", "T1", version(*comments, inquiry), HEAD, BASE,
                                        "maintainer").returncode, 0)
        self.assertFalse(self.writes.exists())

        verified = [page(*comments, inquiry, comment(6, "reviewer", f"Verified in {HEAD}."), **resolved)]
        self.assertEqual(self.invoke(verified, "verify-replies", "maintainer").returncode, 0)
        with_later_objection = [page(
            *comments, inquiry, comment(6, "reviewer", f"Verified in {HEAD}."),
            comment(7, "reviewer", "It still fails after reload."), **resolved,
        )]
        self.assertNotEqual(self.invoke(with_later_objection, "verify-replies", "maintainer").returncode, 0)

        other_objection = comment(7, "another-reviewer", "Keyboard fails.", True)
        verification = comment(8, "reviewer", f"Verified in {HEAD}.", True)
        other_pending = [page(*comments, inquiry, other_objection, verification, **resolved)]
        self.assertNotEqual(self.invoke(other_pending, "verify-replies", "maintainer").returncode, 0)
        other_verified = comment(9, "another-reviewer", f"Verified in {HEAD}.", True)
        all_verified = [page(*comments, inquiry, other_objection, verification, other_verified, **resolved)]
        self.assertEqual(self.invoke(all_verified, "verify-replies", "maintainer").returncode, 0)

        after = [page(*comments, inquiry, comment(6, "maintainer", ""), **resolved)]
        addressed = self.invoke(pending, "reply-comment", "1", version(*comments, inquiry), HEAD, BASE,
                                "Fixed the reported reload case.", after_reply=after, reply_id=6)
        self.assertEqual(addressed.returncode, 0, addressed.stderr)
        self.assertIn("spur-review-disposition-v2 addressed", self.posted.read_text())
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])
        receipt = comment(6, "maintainer", self.posted.read_text())
        final = [page(*comments, inquiry, receipt, **resolved)]
        self.assertEqual(self.invoke(final, "verify-replies", "maintainer").returncode, 0)

    def test_addressed_marker_does_not_cover_other_thread_or_comment_version(self):
        prior = comment(4, "reviewer", "Still broken.", True)
        worker = disposition(5, "maintainer", SPUR, DELEGATED, prior)
        self.assertEqual(self.invoke([page(SPUR, DELEGATED, prior, worker, resolved=True)],
                                     "verify-replies", "maintainer").returncode, 0)
        for changed in (
            page(comment(8, "reviewer", "Unrelated finding."), DELEGATED, prior, worker, resolved=True),
            page(SPUR, DELEGATED, comment(4, "reviewer", "Edited objection."), worker, resolved=True),
            page(SPUR, DELEGATED, prior, comment(6, "reviewer", "New objection."), worker, resolved=True),
            page(SPUR, DELEGATED, prior, comment(5, "bystander", worker["body"]), resolved=True),
        ):
            changed["data"]["repository"]["pullRequest"].update(headRefOid="c" * 40, baseRefOid="d" * 40)
            self.assertNotEqual(self.invoke([changed], "verify-replies", "maintainer").returncode, 0)

    def test_historical_resolved_disposition_survives_revision_advance_only_in_readiness(self):
        updated_head, updated_base = "c" * 40, "d" * 40
        body_digest = hashlib.sha256(HUMAN["body"].encode()).hexdigest()
        v1 = comment(2, "maintainer",
                     f"<!-- spur-review-disposition-v1 addressed head={HEAD} base={BASE} "
                     f"root=1 prior=1 prior-body={body_digest} -->\n\nAddressed.")
        v2 = disposition(2, "maintainer", HUMAN)
        for reply in (v1, v2):
            for revision in (dict(head=updated_head), dict(base=updated_base),
                             dict(head=updated_head, base=updated_base)):
                advanced = [page(HUMAN, reply, resolved=True, **revision)]
                check = self.invoke(advanced, "verify-replies", "maintainer")
                self.assertEqual(check.returncode, 0, check.stderr)
                self.assertFalse(self.writes.exists())
            for resolved in (True, False):
                advanced = [page(HUMAN, reply, resolved=resolved, head=updated_head, base=updated_base)]
                result = self.invoke(advanced, "resolve-thread", "T1", version(HUMAN, reply),
                                     updated_head, updated_base, "maintainer")
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.writes.exists())
            open_thread = [page(HUMAN, reply, head=updated_head, base=updated_base)]
            self.assertNotEqual(self.invoke(open_thread, "verify-replies", "maintainer").returncode, 0)
            for history in (
                (HUMAN, reply, comment(3, "human", "It still fails.")),
                (HUMAN, reply, disposition(3, "maintainer", HUMAN, reply, kind="discussion",
                                           head=updated_head, base=updated_base)),
                (dict(HUMAN, body="Edited concern."), reply),
            ):
                changed = [page(*history, resolved=True, head=updated_head, base=updated_base)]
                self.assertNotEqual(self.invoke(changed, "verify-replies", "maintainer").returncode, 0)
                self.assertFalse(self.writes.exists())

    def test_discussion_after_addressed_reply_requires_new_disposition_or_verification(self):
        answered = disposition(2, "maintainer", SPUR)
        question = disposition(3, "maintainer", SPUR, answered, kind="discussion")
        waiting = [page(SPUR, answered, question, resolved=True)]
        self.assertNotEqual(self.invoke(waiting, "verify-replies", "maintainer").returncode, 0)
        addressed = disposition(4, "maintainer", SPUR, answered, question)
        verified = comment(4, "reviewer", f"Verified in {HEAD}.", True)
        for response in (addressed, verified):
            ready = [page(SPUR, answered, question, response, resolved=True)]
            self.assertEqual(self.invoke(ready, "verify-replies", "maintainer").returncode, 0)

    def test_reply_preflight_requires_the_inspected_comment_version(self):
        edited = comment(1, "human", "Edited concern")
        result = self.invoke([page(edited)], "reply-comment", "1", "1", HEAD, BASE, "Fixed.",
                             after_reply=[page(edited, DELEGATED)])
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.writes.exists())
        self.assertIn(f"latest_comment: {version(edited)}", self.invoke([page(edited)], "fetch-comments").stdout)
        stale = self.invoke([page(edited)], "reply-comment", "1", version(HUMAN), HEAD, BASE, "Fixed.")
        self.assertNotEqual(stale.returncode, 0)
        self.assertFalse(self.writes.exists())
        fresh = self.invoke([page(edited)], "reply-comment", "1", version(edited), HEAD, BASE, "Fixed.",
                            after_reply=[page(edited, DELEGATED)])
        self.assertEqual(fresh.returncode, 0, fresh.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply", "mutation"])

    def test_earlier_comment_edit_invalidates_preflight_readback_and_durable_record(self):
        original = comment(4, "human", "Keyboard issue.")
        edited = dict(original, body="Keyboard issue remains after reload.")
        latest = comment(5, "human", "It also happens on mobile.")
        reply = comment(6, "maintainer", "")
        args = ("reply-comment", "1", version(HUMAN, original, latest), HEAD, BASE, "Fixed both.")
        changed = [page(HUMAN, edited, latest)]
        after = [page(HUMAN, original, latest, reply)]
        changed_after = [page(HUMAN, edited, latest, reply)]
        start = [page(HUMAN, original, latest)]
        self.assertNotEqual(self.invoke(changed, *args, reply_id=6).returncode, 0)
        self.assertFalse(self.writes.exists())
        self.assertNotEqual(self.invoke(start, *args, after_reply=changed_after, reply_id=6).returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])
        readback = self.invoke(start, *args, after_reply=after, after_resolution=changed_after, reply_id=6)
        self.assertNotEqual(readback.returncode, 0)
        self.assertIn("Resolution readback failed", readback.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply", "mutation"])
        durable = comment(6, "maintainer", self.posted.read_text())
        self.assertNotEqual(self.invoke([page(HUMAN, edited, latest, durable, resolved=True)],
                                        "verify-replies", "maintainer").returncode, 0)

    def test_legacy_closed_history_accepts_final_worker_without_a_disposition_marker(self):
        objection = comment(4, "reviewer", "Still broken.", True)
        final = comment(5, "maintainer", "Fixed that case too.")
        legacy = [page(SPUR, DELEGATED, objection, final, resolved=True)]
        self.assertEqual(self.invoke(legacy, "verify-replies", "maintainer").returncode, 0)
        self.assertNotEqual(self.invoke([page(SPUR, DELEGATED, objection, final)],
                                        "verify-replies", "maintainer").returncode, 0)
        question = disposition(6, "maintainer", SPUR, DELEGATED, objection, kind="discussion")
        marked = [page(SPUR, DELEGATED, objection, question, final, resolved=True)]
        self.assertNotEqual(self.invoke(marked, "verify-replies", "maintainer").returncode, 0)

    def test_historical_verification_confirms_previous_disposition_but_not_later_feedback(self):
        addressed = disposition(2, "maintainer", SPUR)
        verified = dict(VERIFIED, createdAt="2026-12-29T07:05:01Z")
        advanced = dict(resolved=True, head="c" * 40, base="d" * 40)
        confirmed = [page(SPUR, addressed, verified, **advanced)]
        result = self.invoke(confirmed, "verify-replies", "maintainer")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.writes.exists())

        objection = comment(4, "reviewer", "A later issue.")
        after_objection = dict(verified, databaseId=5)
        edited = dict(addressed, lastEditedAt="2026-12-29T07:05:00Z")
        for history in (
            (SPUR, addressed, verified, objection),
            (SPUR, addressed, objection, after_objection),
            (SPUR, edited, verified),
            (SPUR, addressed, dict(verified, lastEditedAt="2026-12-29T07:05:02Z")),
        ):
            result = self.invoke([page(*history, **advanced)], "verify-replies", "maintainer")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("RECONCILE LATER COMMENT", result.stderr)
            self.assertFalse(self.writes.exists())

        same_prefix = dict(advanced, head=HEAD[:7] + "c" * 33)
        ambiguous_ack = [page(SPUR, addressed, objection, after_objection, **same_prefix)]
        self.assertNotEqual(self.invoke(ambiguous_ack, "verify-replies", "maintainer").returncode, 0)

    def test_second_reviewer_historical_verification_does_not_clear_newer_objections(self):
        addressed = disposition(2, "maintainer", SPUR)
        verified = comment(3, "second-reviewer", f"Verified in {HEAD}.", True)
        advanced = dict(resolved=True, head="c" * 40, base="d" * 40)
        unchanged = (SPUR, addressed, verified)
        self.assertEqual(self.invoke([page(*unchanged, resolved=True)],
                                     "verify-replies", "maintainer").returncode, 0)
        self.assertEqual(self.invoke([page(*unchanged, **advanced)],
                                     "verify-replies", "maintainer").returncode, 0)

        for reviewer in ("reviewer", "second-reviewer", "third-reviewer"):
            objection = comment(4, reviewer, "A later issue.")
            old_ack = dict(verified, databaseId=5)
            history = [page(*unchanged, objection, old_ack, **advanced)]
            self.assertNotEqual(self.invoke(history, "verify-replies", "maintainer").returncode, 0)
            self.assertFalse(self.writes.exists())

    def test_v1_marker_must_have_covered_the_whole_prefix(self):
        digest = hashlib.sha256(HUMAN["body"].encode()).hexdigest()
        marker = (f"<!-- spur-review-disposition-v1 addressed head={HEAD} base={BASE} "
                  f"root=1 prior=1 prior-body={digest} -->\n\nAddressed.")
        direct = comment(2, "maintainer", marker)
        self.assertEqual(self.invoke([page(HUMAN, direct, resolved=True)],
                                     "verify-replies", "maintainer").returncode, 0)
        prior = comment(4, "human", "An additional concern.")
        digest = hashlib.sha256(prior["body"].encode()).hexdigest()
        incomplete = comment(5, "maintainer", marker.replace("prior=1", "prior=4").replace(
            hashlib.sha256(HUMAN["body"].encode()).hexdigest(), digest,
        ))
        self.assertNotEqual(self.invoke([page(HUMAN, DELEGATED, prior, incomplete, resolved=True)],
                                        "verify-replies", "maintainer").returncode, 0)

    def test_exact_head_verification_must_postdate_an_earlier_comment_edit(self):
        objection = dict(comment(4, "reviewer", "Edited objection.", True),
                         lastEditedAt="2026-12-29T07:05:00.100Z")
        old = dict(VERIFIED, databaseId=5, createdAt="2026-12-29T07:05:00Z")
        new = dict(old, createdAt="2026-12-29T07:05:01Z")
        self.assertNotEqual(self.invoke([page(SPUR, FIX, objection, old, resolved=True)]).returncode, 0)
        self.assertEqual(self.invoke([page(SPUR, FIX, objection, new, resolved=True)]).returncode, 0)

    def test_edited_addressed_reply_requires_fresh_evidence(self):
        original = disposition(2, "maintainer", SPUR)
        edited = dict(original, body=original["body"].replace("Worker response.", "I need a reproduction."),
                      lastEditedAt="2026-12-29T07:05:00Z")
        for record in (edited, dict(original, lastEditedAt=edited["lastEditedAt"])):
            history = [page(SPUR, record, resolved=True)]
            self.assertNotEqual(self.invoke(history, "verify-replies", "maintainer").returncode, 0)
            self.assertNotEqual(self.invoke(history, "resolve-thread", "T1", version(SPUR, record),
                                            HEAD, BASE, "maintainer").returncode, 0)
            self.assertFalse(self.writes.exists())

        old = dict(VERIFIED, createdAt="2026-12-29T07:04:59Z")
        revised = dict(VERIFIED, createdAt="2026-12-29T07:05:01Z",
                       lastEditedAt="2026-12-29T07:05:02Z")
        for invalid in (old, revised):
            self.assertNotEqual(self.invoke([page(SPUR, edited, invalid, resolved=True)],
                                            "verify-replies", "maintainer").returncode, 0)
        fresh_review = dict(VERIFIED, createdAt="2026-12-29T07:05:03Z")
        fresh_worker = disposition(3, "maintainer", SPUR, edited)
        for fresh in (fresh_review, fresh_worker):
            self.assertEqual(self.invoke([page(SPUR, edited, fresh, resolved=True)],
                                         "verify-replies", "maintainer").returncode, 0)

    def test_edited_worker_reply_cannot_fall_back_to_legacy_when_marker_is_removed(self):
        removed = dict(disposition(2, "maintainer", SPUR), body="Can you provide a reproduction?",
                       lastEditedAt="2026-12-29T07:05:00Z")
        marker_free = [page(SPUR, removed, resolved=True)]
        self.assertNotEqual(self.invoke(marker_free, "verify-replies", "maintainer").returncode, 0)
        earlier = disposition(2, "maintainer", SPUR)
        changed = [page(SPUR, earlier, dict(removed, databaseId=3), resolved=True)]
        self.assertNotEqual(self.invoke(changed, "verify-replies", "maintainer").returncode, 0)
        for resolved in (False, True):
            result = self.invoke([page(SPUR, removed, resolved=resolved)], "resolve-thread", "T1",
                                 version(SPUR, removed), HEAD, BASE, "maintainer")
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(self.writes.exists())

        second = dict(comment(3, "maintainer", "Another question."), createdAt="2026-12-29T07:05:01Z")
        evidence_missing = [page(SPUR, removed, second, resolved=True)]
        self.assertNotEqual(self.invoke(evidence_missing, "verify-replies", "maintainer").returncode, 0)
        fresh_review = dict(VERIFIED, databaseId=4, createdAt="2026-12-29T07:05:02Z")
        fresh_worker = disposition(4, "maintainer", SPUR, removed, second)
        for fresh in (fresh_review, fresh_worker):
            self.assertEqual(self.invoke([page(SPUR, removed, second, fresh, resolved=True)],
                                         "verify-replies", "maintainer").returncode, 0)

    def test_addressed_reply_resolves_automatically_and_checks_readback(self):
        args = ("reply-comment", "1", version(HUMAN), HEAD, BASE, "Fixed.")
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
        result = self.invoke([page(HUMAN)], "reply-comment", "1", version(HUMAN), HEAD, BASE,
                             "Question about reproduction.", "--discussion")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_merged_pr_accepts_only_a_revision_checked_discussion_reply(self):
        args = ("reply-comment", "1", version(HUMAN), HEAD, BASE, "Follow-up issue filed.")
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
        objection = comment(4, "human", "Still broken.")
        closed_with_objection = [page(
            HUMAN, DELEGATED, objection,
            resolved=True, resolved_by="maintainer",
        )]
        result = self.invoke(
            [page(HUMAN)], "reply-comment", "1", version(HUMAN), HEAD, BASE, "Fixed.",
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
        resolve = self.invoke(closed_with_objection, "resolve-thread", "T1", version(HUMAN, DELEGATED, objection), HEAD, BASE,
                              "maintainer")
        self.assertNotEqual(resolve.returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_discussion_reply_to_resolved_thread_keeps_resolution(self):
        args = ("reply-comment", "1", version(HUMAN, FIX), HEAD, BASE, "Follow-up issue filed.")
        for state in ("OPEN", "MERGED"):
            resolved = [page(HUMAN, FIX, resolved=True, state=state, resolved_by="owner")]
            self.assertEqual(self.invoke(resolved, *args, "--discussion").returncode, 0)
            self.assertEqual(self.writes.read_text().splitlines(), ["reply"])
            changed = [page(HUMAN, FIX, VERIFIED, resolved=True, state=state, resolved_by="owner")]
            self.assertNotEqual(self.invoke(changed, *args, "--discussion").returncode, 0)
            self.assertFalse(self.writes.exists())

    def test_seen_record_failure_does_not_change_the_github_result(self):
        args = ("reply-comment", "1", version(HUMAN), HEAD, BASE, "Fixed.")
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
        result = self.invoke([page(HUMAN)], "reply-comment", "1", version(HUMAN), HEAD, BASE, "Fixed.",
                             after_reply=[page(HUMAN, DELEGATED)], reply_root=11)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_revision_drift_blocks_initial_write_and_resolution_after_reply(self):
        resolve = ("resolve-thread", "T1", version(HUMAN, FIX), HEAD, BASE)
        reply = ("reply-comment", "1", version(HUMAN), HEAD, BASE, "Fixed.")
        for drift in (dict(head="c" * 40), dict(base="d" * 40), dict(state="CLOSED")):
            self.assertNotEqual(self.invoke([page(HUMAN, FIX, **drift)], *resolve).returncode, 0)
            self.assertFalse(self.writes.exists())
            self.assertNotEqual(self.invoke([page(HUMAN, **drift)], *reply).returncode, 0)
            self.assertFalse(self.writes.exists())
            result = self.invoke([page(HUMAN)], *reply, after_reply=[page(HUMAN, DELEGATED, **drift)])
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_authenticated_reply_cannot_close_after_a_new_objection(self):
        result = self.invoke([page(HUMAN)], "reply-comment", "1", version(HUMAN), HEAD, BASE, "Fixed.",
                             after_reply=[page(HUMAN, DELEGATED, comment(4, "human", "Still broken."))])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_addressed_reply_cannot_cover_objection_arriving_before_its_post(self):
        result = self.invoke(
            [page(HUMAN)], "reply-comment", "1", version(HUMAN), HEAD, BASE, "Fixed.",
            after_reply=[page(HUMAN, comment(4, "human", "Still broken."), comment(5, "maintainer", ""))],
            reply_id=5,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("latest comment changed", result.stderr)
        self.assertEqual(self.writes.read_text().splitlines(), ["reply"])

    def test_stale_missing_or_unanswered_never_mutates(self):
        objection = comment(4, "human", "This still fails.")
        for data in (page(SPUR, FIX, objection), page(HUMAN), page(SPUR, VERIFIED), page(HUMAN, FIX, thread="T2")):
            self.assertNotEqual(self.invoke([data], "resolve-thread", "T1", version(HUMAN, FIX), HEAD, BASE).returncode, 0)
        disputed = [page(SPUR, FIX, objection)]
        self.assertNotEqual(self.invoke(disputed, "resolve-thread", "T1", version(SPUR, FIX, objection),
                                        HEAD, BASE).returncode, 0)
        self.assertNotEqual(self.invoke(
            [page(SPUR, FIX, objection, VERIFIED)], "resolve-thread", "T1",
            version(SPUR, FIX, objection, VERIFIED), HEAD, BASE,
        ).returncode, 0)
        self.assertFalse(self.writes.exists())

    def test_full_comment_ids_and_missing_ids(self):
        missing = [page(SPUR, comment(None, "owner", "Fixed."))]
        self.assertNotEqual(self.invoke(missing, "resolve-thread", "T1", "None", HEAD, BASE).returncode, 0)
        self.assertFalse(self.writes.exists())
        reply = comment("5067563276", "owner", "Fixed.")
        self.assertEqual(self.invoke(
            [page(HUMAN, reply)], "resolve-thread", "T1", version(HUMAN, reply), HEAD, BASE,
        ).returncode, 0)

    def test_wrong_receipt_fails_without_replay(self):
        result = self.invoke([page(HUMAN, FIX)], "resolve-thread", "T1", version(HUMAN, FIX), HEAD, BASE,
                             resolved_id="T2")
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
