#!/bin/bash
set -euo pipefail

REPO=$(gh repo view --json owner,name -q '.owner.login + "/" + .name')
BRANCH=$(git branch --show-current)
PR_NUMBER=$(gh pr list --repo "$REPO" --head "$BRANCH" --state all --limit 1 --json number -q '.[0].number')

if [ -z "$PR_NUMBER" ]; then
    echo "No PR found for branch: $BRANCH" >&2
    exit 1
fi

gh api graphql --paginate --slurp -f owner="${REPO%/*}" -f name="${REPO#*/}" -F number="$PR_NUMBER" -f query='
query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      number
      state
      headRefOid
      baseRefOid
      author { login }
      reviewThreads(first: 50, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        totalCount
        nodes {
          id
          isResolved
          comments(first: 100) {
            totalCount
            nodes {
              databaseId: fullDatabaseId
              author { __typename login }
              createdAt
              lastEditedAt
              path
              line
              body
              diffHunk
            }
          }
        }
      }
    }
  }
}' | python3 -I "$(dirname "$0")/verify_replies.py" "$@"
