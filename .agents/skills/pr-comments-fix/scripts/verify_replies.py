"""Read complete GitHub review threads and evaluate revision-bound reply dispositions."""

import datetime
import hashlib
import json
import re
import sys


def login(comment):
    return (comment.get("author") or {}).get("login")


def fail(message):
    sys.exit(f"FAIL: {message}")


MARKER_PREFIX = "<!-- spur-review-disposition-v"
MARKER = re.compile(
    re.escape(MARKER_PREFIX)
    + r"(?P<version>[12]) (?P<kind>addressed|discussion) "
    + r"head=(?P<head>[a-f0-9]{40}) base=(?P<base>[a-f0-9]{40}) "
    + r"root=(?P<root>\d+) prior=(?P<prior>\d+) "
    + r"prior-(?P<scope>body|thread)=(?P<digest>[a-f0-9]{64}) -->\n\n",
)
VERIFICATION = re.compile(r"Verified in ([a-f0-9]{7,40})\.(?:\n\nWritten by Spur · [^\n]+)?")


def is_worker(comment, workers):
    return (login(comment) or "").lower() in workers


def extend_prefix(prefix, node):
    fields = str(node["databaseId"]), login(node), node["body"], node.get("lastEditedAt")
    encoded = json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(bytes.fromhex(prefix) + encoded).hexdigest()


def prefix_versions(nodes):
    prefix = hashlib.sha256(b"").hexdigest()
    for node in nodes:
        prefix = extend_prefix(prefix, node)
        yield prefix


def timestamp(value):
    return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() if value else 0


if sys.argv[1:2] == ["--append-version"]:
    if len(sys.argv) != 5 or not re.fullmatch(r"\d+:[a-f0-9]{64}", sys.argv[2]) or not sys.argv[3].isdigit():
        fail("expected --append-version INSPECTED_VERSION REPLY_ID WORKER and reply body on stdin")
    reply = {"databaseId": sys.argv[3], "author": {"login": sys.argv[4]},
             "body": sys.stdin.buffer.read().decode("utf-8")}
    print(f"{reply['databaseId']}:{extend_prefix(sys.argv[2].split(':')[1], reply)}")
    sys.exit(0)


def worker_addressed(nodes, prefixes, workers, head, base, resolved, *, historical=False):
    addressed = False
    addressed_head = None
    worker_seen = False
    legacy = True
    pending = set()
    root_id = str(nodes[0]["databaseId"])
    opener = login(nodes[0])
    last_edit = timestamp(nodes[0].get("lastEditedAt"))
    for index, (prior, reply, prefix) in enumerate(zip(nodes, nodes[1:], prefixes), 1):
        body = reply["body"]
        edited = reply.get("lastEditedAt")
        after_edits = not last_edit or timestamp(reply.get("createdAt")) > last_edit
        last_edit = max(last_edit, timestamp(edited))
        last_resolved_reply = resolved and index == len(nodes) - 1
        record = MARKER.match(body)
        if body.startswith(MARKER_PREFIX):
            legacy = False
        if is_worker(reply, workers):
            worker_seen = True
            if edited:
                # An edit could have removed a prior disposition marker.
                legacy = False
                addressed = False
                addressed_head = None
                continue
            if body.startswith(MARKER_PREFIX):
                addressed = False
                addressed_head = None
                if (record and record["kind"] == "addressed"
                        and (historical and resolved or record.group("head", "base") == (head, base))
                        and record["root"] == root_id and record["prior"] == str(prior["databaseId"])):
                    binding = record.group("version", "scope", "digest")
                    addressed = binding == ("2", "thread", prefix) or (
                        index == 1 and after_edits
                        and binding == ("1", "body", hashlib.sha256(prior["body"].encode("utf-8")).hexdigest())
                    )
                if addressed:
                    addressed_head = record["head"]
                    pending.clear()
            # Preserve an already closed, marker-free thread ending in a worker reply.
            elif legacy and after_edits and (last_resolved_reply or not pending):
                addressed = True
                pending.clear()
            continue
        reviewer = login(reply)
        verification = VERIFICATION.fullmatch(body)
        if worker_seen and not edited and after_edits and reviewer and verification:
            if (historical and resolved and addressed_head
                    and addressed_head != head and addressed_head.startswith(verification[1])):
                # Confirm the old disposition without settling later feedback.
                continue
            if head.startswith(verification[1]):
                pending.discard(reviewer)
                if reviewer == opener:
                    addressed = True
                continue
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
    fail("expected --verify [WORKER], --reply/--discussion ROOT LAST_VERSION HEAD BASE "
         "or --resolve THREAD LAST_VERSION HEAD BASE [WORKER]")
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
    prefixes = list(prefix_versions(nodes))
    prior_id = str(nodes[-1]["databaseId"])
    latest_version = f"{prior_id}:{prefixes[-1]}"
    if mode == "--list":
        print(f"===THREAD===\nthread_id: {thread_id}\nresolved: {resolved}")
        print(f"latest_comment: {latest_version}")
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
        if latest_version != args[2]:
            fail("latest comment changed or inspected version missing")
        disposition = "addressed" if mode == "--reply" else "discussion"
        print(json.dumps({
            "repository": repo, "pr": pr["number"], "thread": thread_id,
            "resolveOnReply": mode == "--reply" and must_resolve,
            "disposition": (
                f"{MARKER_PREFIX}2 {disposition} head={revision[0]} base={revision[1]} "
                f"root={args[1]} prior={prior_id} prior-thread={prefixes[-1]} -->"
            ) if spur else None,
        }))
        sys.exit(0)

    if mode == "--resolve":
        if thread_id != args[1]:
            continue
        if latest_version != args[2]:
            fail("latest comment changed or inspected version missing")
        if spur and not worker_addressed(nodes, prefixes, workers, *revision[:2], resolved):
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
    elif spur and not worker_addressed(nodes, prefixes, workers, *revision[:2], resolved, historical=True):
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
