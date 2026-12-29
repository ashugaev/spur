DECISIONS

Append-only log of user design feedback turned into rules. Newest last. Each entry names the rule file it changed.

  date        feedback, paraphrased                            rule                                                                                  where


  2026-11-25  docs restated token values and sizes                 references name tokens and files, never values                                        SKILL.md, all references
  2026-11-25  light theme under-represented in designs             every visual check and design artifact shows both themes, light first-class           contrast.md C2, patterns.md
  2026-11-25  light theme contrast failures                       AA in both themes on worst stacked surface, enforced by registry contrast rules        contrast.md, registry.json
  2026-11-25  organize tokens for maintenance                     one token file, one registry with role per token, one migration file per version       tokens.md, versioning.md
  2026-11-25  simplify                                            prefer deleting or merging a token over adding one; status families collapse into one tone set  tokens.md ADDING A TOKEN
  2026-11-25  heavy follow-ups tracked, not dropped                follow-up work lives in GitHub issues under #1518                                      roadmap.md
  2026-11-25  design for phone and iPad mini too                  every design covers phone, iPad mini and desktop widths                               patterns.md TARGET SIZES, design SKILL.md
  2026-11-25  icons redrawn instead of reused                   reuse repo icon components exactly; new icons only as approved proposals              patterns.md ICONS
  2026-11-25  voice input on every free-text input             free-text inputs carry the voice button with the full state set; strict inputs do not  patterns.md VOICE INPUT
  2026-12-02  iPad layout follows width, not input type          layout by width; touch targets 40px (phone 44px) as hit areas, bar height fixed            patterns.md TARGET SIZES
  2026-12-28  immediate tag edits everywhere                    one optimistic editor across active workspace views                                  components.md OWNERS, patterns.md STATES
  2026-12-28  empty controls clutter the phone agent page       hide empty shortcuts, retain progress and first-add actions                          patterns.md STATES
  2026-12-28  no hotkey hints on phones                         hide shortcut hints, keep keyboard access and terminal key buttons                   patterns.md COPY
  2026-12-28  restore the chain on the sidecar list button         SidecarIcon for sidecar lists, external-link icon for direct service links                patterns.md ICONS
  2026-12-28  inconsistent Handoff close icon                   use IconCloseButton across overlay and modal headers                                 patterns.md OVERLAYS
