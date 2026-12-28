"""Read one PR's complete review threads for listing, resolution or final verification."""

import json
import re
import sys


def login(comment):
    return (comment.get("author") or {}).get("login")


def fail(message):
    sys.exit(f"FAIL: {message}")


def worker_replied(nodes, owner):
    replied = False
    for reply in nodes[1:]:
        if (owner and login(reply) == owner) or (
            reply["viewerDidAuthor"] and login(reply) != login(nodes[0])
        ):
            replied = True
        elif not (
            login(reply) == login(nodes[0])
            and re.fullmatch(r"Verified in [a-f0-9]{7,40}\.(?:\n\nWritten by Spur · [^\n]+)?", reply["body"])
        ):
            replied = False
    return replied


pages = json.load(sys.stdin)
if not pages or any(page.get("errors") for page in pages):
    fail("incomplete GitHub response")
repository = pages[0]["data"]["repository"]
repo = repository["nameWithOwner"]
pr = repository["pullRequest"]
owner = login(pr)
spur = repo.lower() == "ashugaev/spur"
threads = {}
for page in pages:
    current = page["data"]["repository"]
    pull = current["pullRequest"]
    if current["nameWithOwner"] != repo or pull["number"] != pr["number"]:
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
if args and args != ["--verify"] and not (len(args) == 3 and args[0] == "--resolve"):
    fail("expected --verify or --resolve THREAD_ID LAST_COMMENT_ID")
if not args:
    print(f"PR: {pr['number']} ({repo})")
elif args[0] == "--resolve" and args[1] not in threads:
    fail("thread absent from current PR")

issues = []
for thread_id, thread in threads.items():
    nodes = thread["comments"]["nodes"]
    first = nodes[0]
    resolved = thread["isResolved"] is True
    if not args:
        print(f"===THREAD===\nthread_id: {thread_id}\nresolved: {resolved}")
        print(f"comment_id: {first['databaseId']}\nuser: {login(first)}")
        print(f"path: {first['path']}\nline: {first['line']}\nbody: {first['body']}")
        print("diff_hunk_tail:", *first["diffHunk"].splitlines()[-8:], sep="\n")
        for reply in nodes[1:]:
            print(f"  > {reply['databaseId']} @{login(reply)}: {reply['body']}")
        continue

    bot = (first.get("author") or {}).get("__typename") == "Bot"
    must_resolve = spur or (bot and "Written by Spur ·" not in first["body"])
    replied = worker_replied(nodes, owner) if spur else len(nodes) > 1
    if args[0] == "--resolve":
        if thread_id != args[1]:
            continue
        if resolved:
            print("resolved")
        elif not must_resolve or not replied:
            fail("thread requires owner action or a worker reply")
        elif spur and (not args[2] or str(nodes[-1]["databaseId"]) != args[2]):
            fail("read latest comment before resolving")
        else:
            print("resolve")
        break

    if not replied or (must_resolve and not resolved):
        reason = "NO REPLY" if not replied else "NOT RESOLVED"
        issues.append(f"[{reason}] comment_id={first['databaseId']} thread={thread_id}")

if args == ["--verify"]:
    if issues:
        fail("\n".join(issues))
    scope = "all threads" if spur else "non-Spur bot threads"
    print(f"OK: all {len(threads)} threads have replies; {scope} are resolved.")
