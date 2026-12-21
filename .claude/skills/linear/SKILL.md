---
name: linear
description: Guides Linear access and optional Spur work tracking. Use when asked to connect Linear, read or write Linear issues or comments, or track Spur work in Linear. Don't use for Spur Board tasks.
---

CONNECTION

  - Connect the [official Linear MCP server](https://linear.app/docs/mcp) over Streamable HTTP only on request.
  - Configure the active runtime as the MCP client. Check the effective
    session MCP config in Codex or Claude Code. Spur's MCP server exposes Spur tools.
  - Use OAuth or inject a scoped credential from a protected secret store.
  - Verify Linear tools are exposed in the session before use. Report missing access.
  - Use the [Linear GraphQL API](https://linear.app/developers/graphql) directly
    when authorized access is available. Follow [Linear OAuth](https://linear.app/developers/oauth-2-0-authentication) for API OAuth.
  - Keep credentials out of repo files, prompts, logs and replies.

OPERATIONS

  - Verify viewer, workspace, team and project against user scope before work.
  - Read or write issues and comments only on request, within verified permissions.
  - Get separate approval for bulk or irreversible actions.
  - Reconcile ambiguous writes against Linear state. Retry only after confirming no write occurred.
  - Respect [Linear rate limits](https://linear.app/developers/rate-limiting).
  - Report affected issue IDs and links. Include comment IDs and links for comment writes.

OPTIONAL SPUR TRACKING

  - Enable tracking for requested scope and cadence. Keep core Spur work independent of Linear availability.
  - Match source URL or stable work ID before creating a card. Link source issue and PR.
  - Use status for progress and a Focus label for current priorities.
  - Use the team's verified relevance status for old work, or record the relevance check and keep the current status.
  - Record owner, blocker and next action. Refresh from authoritative GitHub and Spur state at requested cadence.
