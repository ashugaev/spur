PR EVIDENCE

  Visible packages/web changes require three-way evidence. Tester captures, designer compares, publisher uploads.
  Nonvisual PR: explicit N/A bullets in both evidence blocks. No images or deviation placeholders.

ITERATIONS

  - First publication: all affected states in assets/pr-body.md format. Count unnumbered original as iteration 1.
  - Group UI feedback since last publication into one numbered PR comment per assets/pr-iteration.md. Unpublished retakes and internal retries stay in same batch.
  - Repeat state heading and three-column table per comparison. Keep state and revisions above images.
  - Show only requested changes and every state they affect, including shared surfaces. Keep full PR validation and interface consent bound to B/H.
  - Pin P to published head user reviewed. Reuse matching AFTER images as BEFORE or capture missing states at P. Never substitute branch base or current UI.
  - Preserve published screenshot blocks, links and conformance history byte-for-byte. Update facts and latest iteration links outside them after readback. No visible delta: no new gallery.
  - Serialize publication per PR. Read body and all comment pages before sending or retrying. Match batch key across all numbers.
  - New batch: freeze next number (highest recorded + 1) and unique public-safe key in handoff and comment marker.
  - Existing batch: verify prepared payload against published content and reuse permalink. Retry confirmed non-delivery once with same number, key and payload. Collision, missing history or uncertain delivery: stop and report.

VERIFICATION

  - One bullet per test run: named test file, passed/total count, revision H.
  - One bullet per proof: live run id, Telegram message ids, screenshot or artifact.
  - Claim without its listed test or proof: delete the claim.

INVENTORY

  - Inventory every affected component state: union of actual used design and current source, including undrawn states and unchanged branches affected by shared styles/layout.
  - Record state ID, semantic state, viewport, theme, input and interaction steps per row; capture-harness coverage never proves completeness.
  - Bind BEFORE to B initially, P for feedback. Bind AFTER to final head H. Record repository, target branch/PR and fixture/environment per run.
  - Bind DESIGN to actual screenshot used: source receipt, immutable version, date, image SHA-256, approval message and approved scope. Publish that snapshot in DESIGN column.
  - Preserve original reference bytes; label newly rendered projections as new, never historical designs used by earlier agents.
  - Mark undrawn states DESIGN NOT DRAWN; bind approved behavior basis or request design/decision. Never claim pixel parity for undrawn states.
  - Exclusions require source line, scope reason and independent reviewer confirmation; config changes or harness omissions never prove unreachable.
  - Missing, stale, unreachable or unapproved evidence stays explicit UNVERIFIED/EVIDENCE MISSING; never infer zero differences.

CAPTURE

  - Assert the intended surface and state before capture; a passing capture test alone is not state proof.
  - Capture baseline and H in separate authorized isolated checkouts/sidecars. Never restore, stash or delete files in operator checkout.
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
  - Prepare immutable body or comment plus SHA-256. Bind repository, target branch/PR, B/H, template revision, inventory, design hashes/approvals, deviations and attachment manifest. For feedback include request, P and prior publication receipt.
  - Attachment manifest binds local path/hash, state/column and uploaded URL; keep local custody fields out of public prose.
  - Verify target/H/template and complete attachments before upload. Publish prepared payload. Revalidate each rewrite.
  - Read back body, comment and head as applicable. Verify rows, deviations, image URLs and historical block hashes. Save permalink and published payload hash beside prepared artifact.

UPLOAD

  - Public-repository attachment uploads are public and irreversible.
  - Read every image back before public upload, including DESIGN; reject operator names, host/path details, real sessions and unrelated project identities. Use fixture data.
  - Retake unsafe captures or disclose privacy-filtered reference copies; preserve originals and compared UI pixels.
  - Publish body via gh pr create/edit, feedback via gh pr comment. Use --body-file. Add --attach only for new images. Resolve local refs relative to prepared file.
  - Publish GitHub URLs only. Reuse verified URLs for identical hashes.
  - Preflight upload limits. Only on overflow split between rows into Part i/n comments under same iteration. Suffix marker key with :i, link every part and resume only missing parts. Keep individual images.
  - Never commit images, never external image host.
