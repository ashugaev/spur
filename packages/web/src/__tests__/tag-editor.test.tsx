import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TagEditor } from "@/components/TagEditor.js";
import { TagsContext, type TagsContextValue } from "@/components/TagsContext.js";
import type { SessionTagTarget } from "@/lib/session-tags.js";

const applyTags = vi.fn().mockResolvedValue(undefined);

const catalog = [
  { name: "bug", description: "A defect to fix", color: "hsl(0 62% 64%)" },
  { name: "docs", description: "Documentation only", color: "hsl(120 62% 64%)" },
];

function renderEditor(
  tags: string[],
  variant: "dots" | "header" | "sheet",
  catalogState: Pick<TagsContextValue, "catalogStatus" | "reloadCatalog"> = {},
) {
  const session: SessionTagTarget = { id: "api-a1", deskKey: "api-a1", status: "running", tags };
  const value: TagsContextValue = {
    catalog,
    applyTags,
    isPending: () => false,
    isToggleBlocked: () => false,
    ...catalogState,
  };
  function Editor() {
    const [opener, setOpener] = useState<HTMLElement | null>(null);
    if (variant !== "sheet") return <TagEditor session={session} variant={variant} />;
    return (
      <>
        {tags.length === 0 ? (
          <button onClick={(event) => setOpener(event.currentTarget)}>Add tag</button>
        ) : null}
        <TagEditor
          session={session}
          variant="sheet"
          sheet={{ opener, onOpen: setOpener, onClose: () => setOpener(null) }}
        />
      </>
    );
  }
  return render(
    <TagsContext.Provider value={value}>
      <Editor />
    </TagsContext.Provider>,
  );
}

describe("TagEditor dots variant", () => {
  beforeEach(() => {
    applyTags.mockReset();
    applyTags.mockResolvedValue(undefined);
  });

  it("renders one colored dot per applied tag in a shrink-0 cluster", () => {
    const { container } = renderEditor(["bug"], "dots");
    const cluster = container.querySelector("div.relative");
    expect(cluster?.className).toContain("shrink-0");

    const dot = screen.getByTitle("bug");
    // jsdom resolves hsl(0 62% 64%) to its rgb form on the dot background.
    expect(dot.getAttribute("style")).toContain("rgb(220, 106, 106)");
  });

  it("caps dots and collapses the rest into a +N indicator", () => {
    renderEditor(["bug", "feature", "docs", "security", "performance", "refactor"], "dots");
    expect(screen.getByTitle("bug")).toBeTruthy();
    expect(screen.getByTitle("security")).toBeTruthy();
    // 6 applied, 4 dots -> "+2"; the overflowed names get no individual dot.
    expect(screen.getByText("+2")).toBeTruthy();
    expect(screen.queryByTitle("performance")).toBeNull();
    expect(screen.queryByTitle("refactor")).toBeNull();
  });

  it("shows a discoverable affordance and opens the popover when no tags applied", () => {
    renderEditor([], "dots");
    const trigger = screen.getByLabelText("Manage tags");
    expect(trigger).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("lists only unapplied tags in the add section and applies them", () => {
    renderEditor(["bug"], "dots");
    fireEvent.click(screen.getByLabelText("Manage tags"));
    // Only docs is unapplied; bug is not offered as an add option.
    expect(screen.getByText("Documentation only")).toBeTruthy();
    expect(screen.queryByText("A defect to fix")).toBeNull();

    fireEvent.click(screen.getByText("Documentation only"));
    expect(applyTags).toHaveBeenCalledWith(expect.objectContaining({ id: "api-a1" }), {
      add: ["docs"],
      remove: [],
    });
  });

  it("removes an applied tag from the popover", () => {
    renderEditor(["bug"], "dots");
    fireEvent.click(screen.getByLabelText("Manage tags"));
    fireEvent.click(screen.getByLabelText("Remove tag bug"));
    expect(applyTags).toHaveBeenCalledWith(expect.objectContaining({ id: "api-a1" }), {
      add: [],
      remove: ["bug"],
    });
  });

  it("closes the popover on Escape", () => {
    renderEditor([], "dots");
    fireEvent.click(screen.getByLabelText("Manage tags"));
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("hides the dot cluster below the sm breakpoint", () => {
    const { container } = renderEditor(["bug"], "dots");
    const cluster = container.querySelector("div.relative");
    expect(cluster?.className).toContain("hidden");
    expect(cluster?.className).toContain("sm:inline-flex");
  });
});

describe("TagEditor phone sheet", () => {
  beforeEach(() => {
    applyTags.mockReset();
    applyTags.mockResolvedValue(undefined);
  });

  it("keeps assigned tags first and finds descriptions with keyboard activation", () => {
    renderEditor(["retired", "docs"], "sheet");
    fireEvent.click(screen.getByRole("button", { name: "Tags · 2" }));
    const dialog = screen.getByRole("dialog", { name: "Tags" });
    expect(dialog).not.toHaveTextContent(/Enter toggle|Esc close|Remove last/);
    const fields = within(dialog).getAllByRole("checkbox");
    expect(fields[0]).toHaveAccessibleName("retired");
    expect(fields[0]).toBeChecked();
    expect(fields[1]).toHaveAccessibleName("docs");
    expect(fields[2]).toHaveAccessibleName("bug");
    const filter = within(dialog).getByRole("searchbox", { name: "Filter tags" });
    fireEvent.change(filter, { target: { value: "defect" } });
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);
    fireEvent.keyDown(filter, { key: "ArrowDown" });
    const option = within(dialog).getByRole("checkbox", { name: "bug" });
    expect(option).toHaveFocus();
    fireEvent.keyDown(option, { key: "Enter" });
    expect(applyTags).toHaveBeenCalledWith(expect.objectContaining({ id: "api-a1" }), {
      toggle: "bug",
    });
  });

  it("permits orphan removal during a catalog error", () => {
    const reloadCatalog = vi.fn();
    renderEditor(["retired"], "sheet", { catalogStatus: "error", reloadCatalog });
    fireEvent.click(screen.getByRole("button", { name: "Tags · 1" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load tags.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(reloadCatalog).toHaveBeenCalledOnce();
    const option = screen.getByRole("checkbox", { name: "retired" });
    fireEvent.click(option);
    expect(applyTags).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "api-a1" }), {
      toggle: "retired",
    });
  });

  it("distinguishes loading the catalog from an empty result", () => {
    renderEditor([], "sheet", { catalogStatus: "pending" });
    expect(screen.queryByRole("button", { name: "Tags · 0" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add tag" }));
    const loading = screen.getByRole("status", { name: "Loading tags" });
    expect(loading).toHaveTextContent(/^$/);
    expect(loading).toHaveClass("loader-skeleton");
    expect(loading).toBeVisible();
    expect(screen.queryByText("No tags")).not.toBeInTheDocument();
  });

  it("shows all selected chips inside the sheet and keeps the trigger compact", () => {
    renderEditor(["bug", "docs", "retired", "other"], "sheet");
    const trigger = screen.getByRole("button", { name: "Tags · 4" });
    expect(trigger.querySelectorAll('[aria-hidden="true"]')).toHaveLength(3);
    fireEvent.click(trigger);
    const selected = screen.getByRole("group", { name: "Selected tags" });
    expect(selected).toHaveClass("flex-wrap");
    expect(within(selected).queryByText("+1")).not.toBeInTheDocument();
    for (const name of ["bug", "docs", "retired", "other"]) {
      expect(within(selected).getByText(name)).toBeInTheDocument();
    }
    expect(screen.getByRole("checkbox", { name: "other" })).toBeChecked();
    expect(screen.getByText("4 selected")).toBeInTheDocument();
  });

  it("removes the last selected tag with Backspace only when the filter is empty", () => {
    renderEditor(["bug", "docs"], "sheet");
    fireEvent.click(screen.getByRole("button", { name: "Tags · 2" }));
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    const filter = screen.getByRole("searchbox", { name: "Filter tags" });
    fireEvent.change(filter, { target: { value: "doc" } });
    fireEvent.keyDown(filter, { key: "Backspace" });
    expect(applyTags).not.toHaveBeenCalled();
    fireEvent.change(filter, { target: { value: "" } });
    fireEvent.keyDown(filter, { key: "Backspace" });
    expect(applyTags).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "api-a1" }), {
      toggle: "docs",
    });
  });
});

describe("TagEditor header variant", () => {
  beforeEach(() => {
    applyTags.mockReset();
    applyTags.mockResolvedValue(undefined);
  });

  it("renders full-name chips tinted from the catalog color", () => {
    renderEditor(["bug"], "header");
    const chip = screen.getByText("bug").closest("span[style]");
    expect(chip).toBeTruthy();
    expect(chip?.getAttribute("style")).toContain("color: var(--color-text-primary)");
    expect(chip?.getAttribute("style")).toContain("color-mix(in srgb, rgb(220, 106, 106) 10%");
    expect(chip?.getAttribute("style")).toContain("color-mix(in srgb, rgb(220, 106, 106) 55%");
  });

  it("exposes a manage-tags trigger that opens the add/remove popover", () => {
    renderEditor(["bug"], "header");
    fireEvent.click(screen.getByLabelText("Manage tags"));
    fireEvent.click(screen.getByText("Documentation only"));
    expect(applyTags).toHaveBeenCalledWith(expect.objectContaining({ id: "api-a1" }), {
      add: ["docs"],
      remove: [],
    });
  });

  it("stays visible at all widths (not hidden below sm)", () => {
    const { container } = renderEditor(["bug"], "header");
    const cluster = container.querySelector("div.relative");
    expect(cluster?.className).not.toContain("hidden");
  });
});
