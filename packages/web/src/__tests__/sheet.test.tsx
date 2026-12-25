import { fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Sheet } from "@/components/Sheet";
import { SwitchVersionDialog } from "@/components/SwitchVersionDialog";

function Harness({
  onClose,
  closeOnEscape = true,
  nestedDialog = false,
}: {
  onClose?: () => void;
  closeOnEscape?: boolean;
  nestedDialog?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [nestedOpen, setNestedOpen] = useState(false);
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
          closeOnEscape={closeOnEscape && !nestedOpen}
          label="More options"
          title="More"
          triggerRef={triggerRef}
          onClose={close}
        >
          <button type="button">Item</button>
          <button disabled type="button">
            Disabled item
          </button>
          <button tabIndex={-1} type="button">
            Untabbable item
          </button>
          {nestedDialog ? (
            <button type="button" onClick={() => setNestedOpen(true)}>
              Open nested dialog
            </button>
          ) : null}
        </Sheet>
      ) : null}
      {nestedOpen ? (
        <SwitchVersionDialog
          autoUpdate={false}
          current="current"
          errorMessage={null}
          pending="next"
          status="idle"
          onCancel={() => setNestedOpen(false)}
          onConfirm={() => undefined}
        />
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

  it("wraps Tab and ShiftTab inside the sheet, excluding disabled and untabbable controls", () => {
    openSheet();
    const first = screen.getByRole("button", { name: "Close more" });
    const last = screen.getByRole("button", { name: "Item" });
    expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(last);
    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(first);
    expect(fireEvent.keyDown(first, { key: "Tab" })).toBe(true);
  });

  it("returns keyboard focus to the sheet when Tab starts outside it", () => {
    const trigger = openSheet();
    trigger.focus();
    expect(fireEvent.keyDown(trigger, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close more" }));
    trigger.focus();
    expect(fireEvent.keyDown(trigger, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Item" }));
  });

  it("yields Tab and Escape to a nested version dialog and resumes trapping after it closes", () => {
    const onClose = vi.fn();
    render(<Harness nestedDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const opener = screen.getByRole("button", { name: "Open nested dialog" });
    fireEvent.click(opener);
    const nested = screen.getByRole("dialog", { name: "Switch Spur version" });
    const buttons = nested.querySelectorAll("button");
    const first = buttons[0]!;
    const last = buttons[buttons.length - 1]!;
    first.focus();
    expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(last);
    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Switch Spur version" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "More options" })).toBeInTheDocument();
    const close = screen.getByRole("button", { name: "Close more" });
    close.focus();
    expect(fireEvent.keyDown(close, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});
