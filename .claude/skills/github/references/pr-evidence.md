PR EVIDENCE

  Own inventory, provenance and publication custody here; presentation: .agents/skills/github/assets/pr-body.md.
  Visible packages/web changes require complete BEFORE / DESIGN / AFTER evidence; tester captures, designer compares, publisher uploads.
  No visible change: replace evidence table and conformance fields with explicit N/A bullets; no images or deviation placeholders.

VERIFICATION

  - One bullet per test run: named test file, passed/total count, revision H.
  - One bullet per proof: live run id, Telegram message ids, screenshot or artifact.
  - Claim without its listed test or proof: delete the claim.

INVENTORY

  - Inventory every affected component state: union of actual used design and current source, including undrawn states and unchanged branches affected by shared styles/layout.
  - Record state ID, semantic state, viewport, theme, input and interaction steps per row; capture-harness coverage never proves completeness.
  - Bind BEFORE to base B, AFTER to final head H; record repository, target branch/PR and fixture/environment per run.
  - Bind DESIGN to actual screenshot used: source receipt, immutable version, date, image SHA-256, approval message and approved scope. Publish that snapshot in DESIGN column.
  - Preserve original reference bytes; label newly rendered projections as new, never historical designs used by earlier agents.
  - Mark undrawn states DESIGN NOT DRAWN; bind approved behavior basis or request design/decision. Never claim pixel parity for undrawn states.
  - Exclusions require source line, scope reason and independent reviewer confirmation; config changes or harness omissions never prove unreachable.
  - Missing, stale, unreachable or unapproved evidence stays explicit UNVERIFIED/EVIDENCE MISSING; never infer zero differences.

CAPTURE

  - Assert the intended surface and state before capture; a passing capture test alone is not state proof.
  - Capture B and H in separate authorized isolated checkouts/sidecars; never restore, stash or delete files in operator checkout.
  - Match browser steps, viewport, theme, input and fixture data; locate changed elements by role/name.
  - Settle/freeze capture clock and motion; move pointer away except intentional hover.
  - Disable development indicators through supported test configuration; never hide error overlays.
  - Save unique per-run evidence paths under "$SPUR_SESSION_ARTIFACTS_DIR"; retain every prior screenshot, manifest and verdict. Recapture to new filenames.
  - Bind each image path/hash to inventory row and revision; align retained captures before reuse.
  - Mocked visual fixtures never replace required real runtime/UI-flow proof.

DESIGN CONFORMANCE

  - Independently compare every required row against bound approved design; record every discovered difference using template's deviation bullets.
  - Summary binds reference/version, approved scope and compared H; status: CONFORMANT | DEVIATIONS OPEN | EVIDENCE MISSING.
  - Item status: FIX REQUIRED | APPROVAL REQUIRED | APPROVED DEVIATION | FIXED | EVIDENCE MISSING.
  - Fix unapproved differences; intentional deviations require matching user approval, fixed items require final-H proof. Tests/reviewers grant no design approval.
  - Claim no differences only after complete independent comparison with matched evidence for every required row.
  - CONFORMANT requires complete evidence and zero unexplained/unapproved differences; approved intentional deviations remain listed.
  - Preserve fixed-item history in append-only local inventory; public list accounts for every discovered difference, including resolved items. Body rewrites never erase unexplained differences.

PUBLICATION HANDOFF

  - Every publisher/body rewrite loads TARGET PROJECT template and this contract, independent of publisher cwd; never substitute another project's format.
  - Prepare immutable body artifact plus SHA-256; bind repository, target branch/PR, B/H, template revision, inventory, design hashes/approvals, deviations and attachment manifest.
  - Attachment manifest binds local path/hash, state/column and uploaded URL; keep local custody fields out of public prose.
  - Verify target/H/template and complete attachments before upload; publish prepared body, never reconstruct a prose recap. Revalidate each rewrite.
  - Read published body/head back; verify required blocks, rows, deviations and images survived upload unchanged. Record uploaded-body receipt beside prepared artifact.

UPLOAD

  - Public-repository attachment uploads are public and irreversible.
  - Read every image back before public upload, including DESIGN; reject operator names, host/path details, real sessions and unrelated project identities. Use fixture data.
  - Retake unsafe captures or disclose privacy-filtered reference copies; preserve originals and compared UI pixels.
  - Attach each inventory image through gh pr create/edit --attach, gh 2.103+; resolve body image refs relative to prepared body. Published images use uploaded URLs only.
  - gh exits nonzero -> retry gh pr edit once with same --body-file and complete attachment manifest; still failing -> report.
  - Never commit images, never external image host.
