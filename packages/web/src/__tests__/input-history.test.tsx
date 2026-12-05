import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useInputHistory } from "@/hooks/useInputHistory";
import { InputHistoryButton } from "@/components/InputHistory";

function HistoryHarness() {
  const history = useInputHistory("spur:test-history");

  return (
    <div>
      <button onClick={() => history.saveEntry("one")} type="button">
        Save one
      </button>
      <button onClick={() => history.saveEntry("two")} type="button">
        Save two
      </button>
      <button onClick={() => history.saveEntry("three")} type="button">
        Save three
      </button>
      <button onClick={() => history.saveEntry("four")} type="button">
        Save four
      </button>
      <button onClick={() => history.saveEntry("five")} type="button">
        Save five
      </button>
      <button onClick={() => history.saveEntry("six")} type="button">
        Save six
      </button>
      <button onClick={() => history.saveEntry("two")} type="button">
        Save two again
      </button>
      <div>{history.entries.map((entry) => entry.value).join(",")}</div>
    </div>
  );
}

describe("useInputHistory", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("keeps only the last five entries and moves duplicates to the front", () => {
    render(<HistoryHarness />);

    for (const name of [
      "Save one",
      "Save two",
      "Save three",
      "Save four",
      "Save five",
      "Save six",
    ]) {
      act(() => {
        screen.getByRole("button", { name }).click();
      });
    }

    expect(screen.getByText("six,five,four,three,two")).toBeInTheDocument();

    act(() => {
      screen.getByRole("button", { name: "Save two again" }).click();
    });

    expect(screen.getByText("two,six,five,four,three")).toBeInTheDocument();
    expect(window.localStorage.getItem("spur:test-history")).toContain('"value":"two"');
    expect(window.localStorage.getItem("spur:test-history")).not.toContain('"value":"one"');
  });
});

describe("InputHistoryButton", () => {
  it("anchors outside composer overflow and preserves selection and timestamps", () => {
    const onSelect = vi.fn();
    render(
      <InputHistoryButton
        entries={[{ value: "Saved task", savedAt: "2026-11-28T10:15:00Z" }]}
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByRole("dialog", { name: "Input history" })).toHaveClass("fixed");
    expect(screen.getByText("2026-11-28 10:15 UTC")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Saved task/ }));
    expect(onSelect).toHaveBeenCalledWith("Saved task");
    expect(screen.queryByRole("dialog", { name: "Input history" })).not.toBeInTheDocument();
  });

  it("shows empty history and closes on Escape and outside pointer", () => {
    render(<InputHistoryButton entries={[]} onSelect={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "History" });
    fireEvent.click(trigger);
    expect(screen.getByText("No history.")).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});
