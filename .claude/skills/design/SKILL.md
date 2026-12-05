---
name: design
description: Prepare proposed UI screenshots and approval evidence before visible packages/web changes. Use when producing UI previews or defining their handoff contract.
---

DESIGN: workflow in docs/design-workflow.md.

SUPPLIED DESIGN

  Treat supplied design as highest visual authority. Reproduce it pixel-perfect across in-scope states.
  Never adapt supplied design to existing components, tokens or conventions.
  Measure original's computed styles and bounding boxes; never estimate by eye.
  List values without matching tokens; never substitute nearest token silently.
  Retrieve Claude Design through Claude Code ToolSearch `select:DesignSync`. Use read-only `list_projects`, `get_project`, `list_files`, and `get_file`.
  Run interactive `/design-login` when DesignSync reports missing authorization. Check DesignSync even when Codex has no connector or `claude mcp list` omits it.
  Download original into handoff artifacts. Verify it came from the operator-supplied source. Record source URL or attachment ID, downloaded filename and verification evidence in design-spec.md.
  Require original before implementation. Reject locally authored substitutes as evidence of source design.
  Compare preview and implementation screenshots with original at matching viewport, theme and state. Record visual results in design-spec.md. Passing tests alone cannot establish fidelity.

COMPLETENESS: before implementation.

  Compare current product/code with design; map scenarios/states to design coverage in design-spec.md.
  Cover conditions, transitions, dependencies, errors, loading, empty, disabled, variants and responsive layouts.
  Require received design to depict every current in-scope feature/state before dependent implementation; send omissions to design agent for drawing and user as gap report.
  Recheck revisions; never invent missing elements/states/behavior or claim implemented code as received design.

PREVIEW

  Resolve conflicts through design-system SOURCE OF TRUTH.
  Render in isolated sidecar or local HTML.
  Save screenshot before implementation; keep preview code in artifacts.

CONTRAST: every action and label, both themes.

  Measure rendered/computed colors against composited backgrounds, including images/overlays.
  Thresholds and token fixes: design-system references/contrast.md.
  Route supplied-design contrast conflicts through design-system SOURCE OF TRUTH. Fix other failures before handoff.

HANDOFF: $SPUR_SESSION_ARTIFACTS_DIR/design/, never committed.

  screenshots      changed components and affected states at design-system patterns.md TARGET SIZES; retain prior versions
  design-spec.md    before/after; screenshots; components/states; acceptance;
                    Approval status: pending or approved by user @ <ISO>;
                    approval message/scope; Telegram delivery evidence or unavailable
  *.html           preview
  discrepancies.md maintain gap register: ID, evidence, status; retain closed entries

  Bind actual used screenshots and source approval per .agents/skills/github/references/pr-evidence.md; preserve historical bytes, distinguish new projections.

APPROVAL

  Count supplied Claude Design plus implementation request as approval for matching scope/design system/behavior; never re-ask.
  Without matching approval, ask in session chat: screenshot plus one line, no before/after restatement; typed reply counts.
  Mirror request and screenshot through available `telegram` to one authorized recipient; attach screenshot, never substitute link; follow agent-protocol.md.
  Absent or failed Telegram: continue approval in current chat only.
  Save screenshot proof even with matching prior approval.
  Return APPROVED or PENDING_APPROVAL; manager owns wait/revisions.
  Downstream agents read design-spec.md; scope changes require matching approval.
