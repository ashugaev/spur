"""Read complete GitHub review threads and evaluate revision-bound reply dispositions."""

import hashlib
import json
import re
import sys


def login(comment):
    return (comment.get("author") or {}).get("login")


def fail(message):
    sys.exit(f"FAIL: {message}")


MARKER_PREFIX = "<!-- spur-review-disposition-v1 "
MARKER = re.compile(
    re.escape(MARKER_PREFIX)
    + r"(addressed|discussion) head=([a-f0-9]{40}) base=([a-f0-9]{40}) "
    + r"root=(\d+) prior=(\d+) prior-body=([a-f0-9]{64}) -->\n\n",
)
VERIFICATION = re.compile(r"Verified in ([a-f0-9]{7,40})\.(?:\n\nWritten by Spur · [^\n]+)?")


def is_worker(comment, workers):
    return (login(comment) or "").lower() in workers


def comment_version(node):
    return str(node["databaseId"]), hashlib.sha256(node["body"].encode("utf-8")).hexdigest()


def worker_addressed(nodes, workers, head, base):
    addressed = False
    worker_seen = False
    legacy = True
    pending = set()
    root_id = str(nodes[0]["databaseId"])
    opener = login(nodes[0])
    for prior, reply in zip(nodes, nodes[1:]):
        body = reply["body"]
        if is_worker(reply, workers):
            worker_seen = True
            if body.startswith(MARKER_PREFIX):
                legacy = False
                record = MARKER.match(body)
                if not record or record[4] != root_id or record.group(5, 6) != comment_version(prior):
                    addressed = False
                elif record[1] == "addressed":
                    addressed = record.group(2, 3) == (head, base)
                    if addressed:
                        pending.clear()
            elif legacy:
                addressed = True
            continue
        legacy = False
        reviewer = login(reply)
        verification = VERIFICATION.fullmatch(body)
        if worker_seen and reviewer and verification and head.startswith(verification[1]):
            pending.discard(reviewer)
            if reviewer == opener:
                addressed = True
        else:
            pending.add(reviewer)
    return addressed and not pending


pages = json.load(sys.stdin)
if not pages or any(page.get("errors") for page in pages):
    fail("incomplete GitHub response")
repository = pages[0]["data"]["repository"]
repo = repository["nameWithOwner"]
pr = repository["pullRequest"]
spur = repo.lower() == "ashugaev/spur"
revision = (pr["headRefOid"], pr["baseRefOid"], pr["state"])
threads = {}
for page in pages:
    current = page["data"]["repository"]
    pull = current["pullRequest"]
    if (
        current["nameWithOwner"] != repo
        or pull["number"] != pr["number"]
        or (pull["headRefOid"], pull["baseRefOid"], pull["state"]) != revision
    ):
        fail("PR changed during pagination")
    connection = pull["reviewThreads"]
    for thread in connection["nodes"]:
        comments = thread["comments"]
        if not comments["nodes"] or comments["totalCount"] != len(comments["nodes"]):
            fail(f"incomplete comments on {thread['id']}")
        if any(not str(c["databaseId"]).isdigit() for c in comments["nodes"]):
            fail(f"missing comment ID on {thread['id']}")
        if thread["id"] in threads:
            fail("threads changed during pagination")
        threads[thread["id"]] = thread
if connection["pageInfo"]["hasNextPage"] or len(threads) != connection["totalCount"]:
    fail("incomplete review threads")

args = sys.argv[1:]
mode = args[0] if args else "--list"
if (
    (mode == "--list" and args)
    or (mode == "--verify" and len(args) not in (1, 2))
    or (mode in ("--reply", "--discussion") and len(args) != 5)
    or (mode == "--resolve" and len(args) not in (5, 6))
    or mode not in ("--list", "--verify", "--reply", "--discussion", "--resolve")
):
    fail("expected --verify [WORKER], --reply/--discussion ROOT LAST HEAD BASE "
         "or --resolve THREAD LAST HEAD BASE [WORKER]")
if mode in ("--reply", "--discussion", "--resolve") and tuple(args[3:5]) != revision[:2]:
    fail("PR head or base changed")
if mode in ("--reply", "--resolve") and revision[2] != "OPEN":
    fail("PR is no longer open")

worker = args[-1] if (mode == "--verify" and len(args) == 2) or len(args) == 6 else None
workers = {actor.lower() for actor in (login(pr), worker) if actor}
if mode == "--list":
    print(f"PR: {pr['number']} ({repo})\nhead: {revision[0]}\nbase: {revision[1]}")

issues = []
for thread_id, thread in threads.items():
    nodes = thread["comments"]["nodes"]
    first = nodes[0]
    resolved = thread["isResolved"] is True
    if mode == "--list":
        print(f"===THREAD===\nthread_id: {thread_id}\nresolved: {resolved}")
        print(f"comment_id: {first['databaseId']}\nuser: {login(first)}")
        print(f"path: {first['path']}\nline: {first['line']}\nbody: {first['body']}")
        print("diff_hunk_tail:", *first["diffHunk"].splitlines()[-8:], sep="\n")
        for reply in nodes[1:]:
            print(f"  > {reply['databaseId']} @{login(reply)}: {reply['body']}")
        continue

    bot = (first.get("author") or {}).get("__typename") == "Bot"
    must_resolve = spur or (bot and "Written by Spur ·" not in first["body"])
    if mode in ("--reply", "--discussion"):
        if str(first["databaseId"]) != args[1]:
            continue
        if str(nodes[-1]["databaseId"]) != args[2]:
            fail("latest comment changed")
        prior_id, prior_body = comment_version(nodes[-1])
        disposition = "addressed" if mode == "--reply" else "discussion"
        print(json.dumps({
            "repository": repo, "pr": pr["number"], "thread": thread_id,
            "resolveOnReply": mode == "--reply" and must_resolve,
            "disposition": (
                f"{MARKER_PREFIX}{disposition} head={revision[0]} base={revision[1]} "
                f"root={args[1]} prior={prior_id} prior-body={prior_body} -->"
            ) if spur else None,
        }))
        sys.exit(0)

    if mode == "--resolve":
        if thread_id != args[1]:
            continue
        if str(nodes[-1]["databaseId"]) != args[2]:
            fail("latest comment changed")
        if spur and not worker_addressed(nodes, workers, *revision[:2]):
            fail("thread requires an addressed worker reply and reconciled follow-up")
        if resolved:
            print("resolved")
            sys.exit(0)
        if not must_resolve:
            fail("thread requires an addressed worker reply")
        if len(nodes) < 2:
            fail("thread has no reply")
        print("resolve")
        sys.exit(0)

    replied = any(is_worker(reply, workers) for reply in nodes[1:]) if spur else len(nodes) > 1
    if not replied:
        reason = "NO REPLY"
    elif must_resolve and not resolved:
        reason = "NOT RESOLVED"
    elif spur and not worker_addressed(nodes, workers, *revision[:2]):
        reason = "RECONCILE LATER COMMENT"
    else:
        continue
    issues.append(f"[{reason}] comment_id={first['databaseId']} thread={thread_id}")

if mode in ("--reply", "--discussion", "--resolve"):
    fail("thread absent from current PR")

if mode == "--verify":
    if issues:
        fail("\n".join(issues))
    scope = "all threads" if spur else "non-Spur bot threads"
    print(f"OK: all {len(threads)} threads have replies; {scope} are resolved.")
