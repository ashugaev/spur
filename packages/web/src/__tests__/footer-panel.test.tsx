import { fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { FooterPanel } from "@/components/FooterPanel";
import { ShortcutHints } from "@/components/ShortcutHints";
import { PHONE_QUERY } from "@/hooks/useMediaQuery";
import { TOUCH_POINTER_QUERY } from "@/lib/footer-popover";

const originalMatchMedia = window.matchMedia;

function stubMedia(matching: string[]) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: matching.includes(query),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

function Harness({ variant }: { variant: "compact" | "panel" }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div>
      <button ref={triggerRef} type="button" onClick={() => setOpen((value) => !value)}>
        Trigger
      </button>
      <FooterPanel
        align="left"
        open={open}
        title="Usage"
        triggerRef={triggerRef}
        variant={variant}
        widthClass="w-[256px]"
        onClose={() => setOpen(false)}
      >
        <p>content</p>
      </FooterPanel>
    </div>
  );
}

function open(variant: "compact" | "panel") {
  render(<Harness variant={variant} />);
  fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
}

describe("FooterPanel", () => {
  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { writable: true, value: originalMatchMedia });
  });

  it("renders an anchored popover from sm, not a modal sheet", () => {
    stubMedia([]);
    open("compact");
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    expect(dialog).not.toHaveAttribute("aria-modal");
    expect(dialog.className).toContain("absolute");
    expect(dialog.className).toContain("bottom-full");
    expect(dialog.className).toContain("[--footer-popover-margin:7px]");
    expect(dialog.className).toContain("touch:[--footer-popover-margin:23px]");
    expect(dialog.className).toContain("mb-[var(--footer-popover-margin)]");
    expect(dialog.className).toContain("w-[256px]");
    expect(dialog.className).toContain("max-w-full");
    expect(screen.queryByTestId("sheet-scrim")).toBeNull();
  });

  it("renders a bottom sheet below sm", () => {
    stubMedia([PHONE_QUERY]);
    open("compact");
    expect(screen.getByRole("dialog", { name: "Usage" })).toHaveAttribute("aria-modal", "true");
    expect(screen.getByTestId("sheet-scrim")).toBeInTheDocument();
  });

  it("panel header shows the Escape hint in its tooltip on a mouse", () => {
    stubMedia([]);
    open("panel");
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    expect(dialog.className).toContain("w-[400px]");
    expect(dialog.className).toContain(
      "max-h-[min(640px,calc(100dvh_-_1.5rem_-_var(--footer-popover-margin)))]",
    );
    const close = screen.getByRole("button", { name: "Close usage" });
    expect(close).toHaveAttribute("title", "Close usage (Esc)");
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the panel header close target at 40px on touch", () => {
    stubMedia([TOUCH_POINTER_QUERY]);
    open("panel");
    const close = screen.getByRole("button", { name: "Close usage" });
    expect(close).toHaveAttribute("title", "Close usage");
    expect(close).toHaveClass("size-8", "touch:after:size-10");
  });

  it("shows an icon for a phone host even above the sheet width with a mouse", () => {
    stubMedia([]);
    render(
      <ShortcutHints phone>
        <Harness variant="panel" />
      </ShortcutHints>,
    );
    const trigger = screen.getByRole("button", { name: "Trigger" });
    fireEvent.click(trigger);
    const close = screen.getByRole("button", { name: "Close usage" });
    expect(close).toHaveAttribute("title", "Close usage");
    expect(close).toHaveClass("after:size-11");
    expect(close.querySelector("svg")).toBeTruthy();
    fireEvent.click(close);
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the phone panel on the independent sheet height cap", () => {
    stubMedia([PHONE_QUERY, TOUCH_POINTER_QUERY]);
    open("panel");
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.className).toContain("max-h-[78dvh]");
    expect(dialog.className).not.toContain("--footer-popover-margin");
  });

  it("Escape closes the popover and focuses the trigger", () => {
    stubMedia([]);
    open("panel");
    document.body.focus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Trigger" }));
  });
});
