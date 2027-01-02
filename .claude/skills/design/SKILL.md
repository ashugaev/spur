---
name: design
description: Verifies Claude Artifact links and project exports. Use for design source retrieval, UI previews and approval evidence before visible packages/web changes. Excludes publishing.
---

DESIGN: screenshot contract; workflow in docs/design-workflow.md.

PREVIEW

  Render proposed UI in isolated sidecar or local HTML preview, any runtime.
  Load design-system; use existing components and tokens.
  Save screenshot before dependent implementation; preview code stays in artifacts.

CONTRAST: every actionable element (button, icon, link, control) and its label.

  Background: surface it renders on, incl. images, translucent and overlay layers, both themes.
  Thresholds and token fixes: design-system references/contrast.md.
  Measure rendered pixels or computed colors, never token names.
  Fail: fix before handoff.

CLAUDE ARTIFACTS

  Preserve /artifact/<slug>#page-…, /code/artifact/… and chat URLs intact, including queries and fragments.
  Use supplied ZIP immediately.
  Save source read-only under HANDOFF. Never edit or publish upstream.
  Reject proxy replies, HTTP 200 viewer shells and gallery listings as proof of source access.

  WITHOUT SOURCE
  - Use interactive Claude Code with eligible direct claude.ai login.
  - Choose Design name → Hand off to Claude Code when offered, otherwise /artifacts or supported shared URL.
  - Expect Artifacts off by default in terminal -p, Agent SDK and MCP server contexts.
  - See https://code.claude.com/docs/en/artifacts.md#read-an-artifact-shared-with-you
  - If unreadable, request Share or ⋯ → Export → Entire project (.zip) from current edited project.
  - Skip migrated original exports missing later edits.

  VERIFY BEFORE HANDOFF
  - Verify every supplied hash against raw bytes before transformation.
  - Stop on mismatch and request matching source.
  - Inspect actual files. Check README omissions, canvas.json and spec.md when present.
  - Prefer explicit current canvas/spec revisions over superseded boards.
  - Render requested page. Resolve missing page IDs from available metadata and rendered content.
  - Ask on unresolved page or revision. Never substitute stale archives.
  - Record locator, source, revision, hashes, page evidence and uncertainty in design-spec.md.
  - Never infer live revision from export snapshot.

USER DESIGN: treat supplied designs (Figma, Claude Artifact, HTML, screenshot) as approved specs.

  Build pixel-perfect: sizes, spacing, radius, borders, type, colors, shadows, icons, every state shown.
  Measure the rendered design: computed styles, bounding boxes. Never estimate by eye.
  Value with no matching token: list it; never swap in the nearest token silently.
  Case the design omits, or needing data or behavior the app lacks: add to gap list, report to user; never invent.
  Scope: elements the design shows and surfaces they open.

HANDOFF: $SPUR_SESSION_ARTIFACTS_DIR/design/, never committed.

  screenshots       changed components and affected states at design-system patterns.md TARGET SIZES; retain prior versions
  design-spec.md    current -> proposed behavior; screenshot paths;
                    components/states; acceptance criteria;
                    Approval status: pending | approved by user @ <ISO>;
                    approval message and scope; declared request id
  *.html           local preview when used

  Bind actual used screenshots and source approval per .agents/skills/github/references/pr-evidence.md; preserve historical bytes, distinguish new projections.

APPROVAL

  Ask approval in current session chat; typed reply there is approval. Declare it: `"$SPUR_STATUS_COMMAND" needs_input --question "<request>" --image <screenshot>` per agent-protocol.md; any source answers.
  Request is screenshot plus one-line request, never prose current -> proposed restatement.
  Reuse prior approval matching scope; still save screenshot proof.
  Return APPROVED or PENDING_APPROVAL; manager owns wait and revisions.
  Downstream agents read design-spec.md; changed scope needs matching approval.
