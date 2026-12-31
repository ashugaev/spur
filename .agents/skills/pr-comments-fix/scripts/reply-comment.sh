#!/bin/bash
set -euo pipefail

if [[ $# -lt 5 || $# -gt 6 || (${6:-} != "" && ${6:-} != --discussion) ]]; then
    echo "Usage: reply-comment.sh ROOT LAST_VERSION HEAD BASE BODY [--discussion]" >&2
    exit 2
fi
dir=$(dirname "$0")
root="$1"
mode=--reply
if [[ ${6:-} == --discussion ]]; then
    mode=--discussion
fi
context=$(bash "$dir/fetch-comments.sh" "$mode" "$root" "$2" "$3" "$4")
endpoint=$(jq -er '"repos/\(.repository)/pulls/\(.pr)/comments"' <<< "$context")
thread=$(jq -er '.thread' <<< "$context")
marker=$(jq -r '.disposition // empty' <<< "$context")
body="$5"
if [[ -n "$marker" ]]; then
    body="$marker"$'\n\n'"$body"
fi
if ! receipt=$(gh api "$endpoint/$root/replies" -f body="$body"); then
    echo "Reply not confirmed. Read the thread before another write." >&2
    exit 1
fi
if ! reply=$(jq -er --arg root "$root" --arg body "$body" '
    select((.in_reply_to_id | tostring) == $root and .body == $body and (.id | type) == "number")
    | [.id, (.user.login | strings | select(length > 0))] | select(length == 2) | @tsv
' <<< "$receipt"); then
    echo "Reply receipt incomplete. Read the thread before another write." >&2
    exit 1
fi
IFS=$'\t' read -r new_id worker <<< "$reply"
printf 'reply_id: %s\nworker: %s\n' "$new_id" "$worker"

resolve_status=0
if jq -e '.resolveOnReply' <<< "$context" >/dev/null; then
    if version=$(printf '%s' "$body" | python3 -I "$dir/verify_replies.py" --append-version "$2" "$new_id" "$worker"); then
        bash "$dir/resolve-thread.sh" "$thread" "$version" "$3" "$4" "$worker" || resolve_status=$?
    else
        echo "Could not pin reply version for resolution. Read the thread before another write." >&2
        resolve_status=1
    fi
fi
if [ -n "${SPUR_PROJECT:-}" ]; then
    spur_cli="${SPUR_SESSION_TOOL_DIR:+$SPUR_SESSION_TOOL_DIR/}spur"
    if ! "$spur_cli" comment-seen record "$new_id" >&2; then
        printf 'Could not mark GitHub reply %s as seen in Spur.\n' "$new_id" >&2
    fi
fi
exit "$resolve_status"
