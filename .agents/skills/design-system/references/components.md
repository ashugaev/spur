COMPONENTS

Owner file per primitive. Screens compose; never restyle internals.


OWNERS

  packages/web/src/design/classes.ts       shared recipes
  packages/web/src/design/tone.ts          status tone type and helpers
  packages/web/src/components/DataRow.tsx  row shell and actions
  packages/web/src/design/tag.ts           tag chips
  packages/web/src/components/TagEditor.tsx  shared tag editing across rows, headers and sheets
  packages/web/src/components/             primitive APIs and state behavior
  packages/web/src/components/Sheet.tsx        phone bottom sheet; renders in place, no portal
  packages/web/src/components/IconCloseButton.tsx  overlay header close control and hit area
  packages/web/src/components/Segmented.tsx    three-way radios or tabs; sizes menu, sheet, panel
  packages/web/src/components/FooterPanel.tsx  footer surface: popover from sm, Sheet below sm


ADDING A PRIMITIVE

  1  Two or more callers with the same recipe. One caller: keep it local.
  2  Owner file in components/ or recipe in classes.ts. Props: tone, size, variant as unions.
  3  Registry recipe entry when classes.ts gains an export; minor bump; migration file.
  4  Migrate existing duplicates in the same change or list them in roadmap.md.

  New UI design: every new reusable control goes to the DS canvas board 04b as proposed (base) or 05 (composite), marked new or naming the recipe it extends. Approved, it follows steps 1-4.

  Consolidation targets: references/roadmap.md NEXT.
