#!/bin/bash
set -euo pipefail

dir=$(dirname "$0")
ACTION=$(bash "$dir/fetch-comments.sh" --resolve "$@")
if [[ "$ACTION" == resolved ]]; then
    exit 0
fi
[[ "$ACTION" == resolve ]] || exit 1

if ! gh api graphql -f id="$1" -f query='
mutation($id: ID!) {
  resolveReviewThread(input: {threadId: $id}) { thread { id isResolved } }
}' | jq -e --arg id "$1" '(.errors == null) and
  (.data.resolveReviewThread.thread | .id == $id and .isResolved == true)' >/dev/null; then
    echo "Resolution not confirmed. Read the thread before another write." >&2
    exit 1
fi
if [[ "$(bash "$dir/fetch-comments.sh" --resolve "$@")" != resolved ]]; then
    echo "Resolution readback failed. Read the thread before another write." >&2
    exit 1
fi
printf 'resolved: %s\n' "$1"
