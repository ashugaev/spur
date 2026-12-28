# Approve proposed UI

Use for visible `packages/web` changes, in any agent runtime.

1. Render proposed components and affected states in an isolated sidecar or local HTML preview; verify [sidecar source identity](commands.md#sidecars).
2. Save screenshot and approval handoff to `$SPUR_SESSION_ARTIFACTS_DIR/design/` per [design skill](../.agents/skills/design/SKILL.md).
3. Present current → proposed change and approval request in the session chat. Typed reply there is approval.
4. Session has Telegram: also send screenshot as an image attachment and mirror the request; route text/buttons and screenshot per [telegram skill](../.agents/skills/telegram/SKILL.md). Missing Telegram never blocks.
5. Record matching user approval before dependent implementation. Prior approval covering scope counts; screenshot proof still required.

Keep preview code in artifacts. Follow [design-system](../.agents/skills/design-system/SKILL.md) for components and tokens.

Route approval and gate order through [manager](../.agents/skills/manager/SKILL.md) and [agent protocol](../.agents/skills/github/references/agent-protocol.md). Review implemented UI through `designer`.

Publish all affected states and design deviations in the [initial PR](../.agents/skills/github/assets/pr-body.md).
After each round of user feedback, add a [numbered comment](../.agents/skills/github/assets/pr-iteration.md) showing only the requested changes and affected states.
Compare with the version the user reviewed. Preserve earlier galleries per the [PR evidence contract](../.agents/skills/github/references/pr-evidence.md).

At a stop, name exact blocker, rule/tool source, current → proposed change and required action in 2–3 lines. Continue independent work while awaiting approval.
