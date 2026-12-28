#!/bin/bash
set -euo pipefail

THREAD_ID="$1"
ACTION=$(bash "$(dirname "$0")/fetch-comments.sh" --resolve "$THREAD_ID" "${2:-}")
if [[ "$ACTION" == resolved ]]; then
    exit 0
fi
[[ "$ACTION" == resolve ]] || exit 1

gh api graphql -f id="$THREAD_ID" -f query='
mutation($id: ID!) {
  resolveReviewThread(input: {threadId: $id}) { thread { id isResolved } }
}' | jq -e --arg id "$THREAD_ID" '(.errors == null) and
  (.data.resolveReviewThread.thread | .id == $id and .isResolved == true)'
