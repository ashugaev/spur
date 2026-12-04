import { fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Sheet } from "@/components/Sheet";

function Harness({
  onClose,
  closeOnEscape = true,
}: {
  onClose?: () => void;
  closeOnEscape?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const close = () => {
    onClose?.();
    setOpen(false);
  };
  return (
    <div>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
        More
      </button>
      {open ? (
        <Sheet
          className="text-meta"
          closeOnEscape={closeOnEscape}
          label="More options"
          title="More"
          triggerRef={triggerRef}
          onClose={close}
        >
          <button type="button">Item</button>
        </Sheet>
      ) : null}
    </div>
  );
}

function openSheet(onClose?: () => void) {
  render(<Harness onClose={onClose} />);
  const trigger = screen.getByRole("button", { name: "More" });
  trigger.focus();
  fireEvent.click(trigger);
  return trigger;
}

describe("Sheet", () => {
  it("is a modal dialog named by its label, titled, with a 32px close button focused", () => {
    openSheet();
    const dialog = screen.getByRole("dialog", { name: "More options" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.className).toContain("text-meta");
    expect(dialog.className).toContain("max-h-[78dvh]");
    expect(dialog.className).toContain("pb-6");
    expect(screen.getByRole("heading", { name: "More" })).toBeInTheDocument();
    const close = screen.getByRole("button", { name: "Close more" });
    expect(close.className).toContain("h-8 w-8");
    expect(document.activeElement).toBe(close);
  });

  it("closes on a scrim tap", () => {
    const onClose = vi.fn();
    openSheet(onClose);
    fireEvent.click(screen.getByTestId("sheet-scrim"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on X and returns focus to the trigger", () => {
    const trigger = openSheet();
    fireEvent.click(screen.getByRole("button", { name: "Close more" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on Escape and returns focus to the trigger", () => {
    const trigger = openSheet();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("does not take focus back when focus already left the sheet", () => {
    render(
      <>
        <Harness />
        <button type="button">Elsewhere</button>
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    fireEvent.click(screen.getByTestId("sheet-scrim"));
    expect(document.activeElement).toBe(elsewhere);
  });

  it("ignores Escape while a nested dialog owns it", () => {
    const onClose = vi.fn();
    render(<Harness closeOnEscape={false} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "More options" })).toBeInTheDocument();
  });
});
