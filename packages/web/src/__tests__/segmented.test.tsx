import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Segmented, segmentedPanelId, segmentedTabId } from "@/components/Segmented";

const OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

describe("Segmented", () => {
  it("renders a radiogroup with one checked radio and reports clicks", () => {
    const onChange = vi.fn();
    render(
      <Segmented
        label="Theme"
        options={OPTIONS}
        role="radio"
        size="menu"
        value="light"
        onChange={onChange}
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "Theme" });
    expect(group.className).toContain("grid-cols-3");
    expect(group.className).toContain("border-[var(--color-border-strong)]");
    const radios = screen.getAllByRole("radio");
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    const on = screen.getByRole("radio", { name: "Light" });
    expect(on.className).toContain("bg-[var(--color-accent)]");
    expect(on.className).toContain("text-[var(--color-text-inverse)]");
    const off = screen.getByRole("radio", { name: "Dark" });
    expect(off.className).toContain("text-[var(--color-text-tertiary)]");
    expect(off.className).toContain("border-l");
    expect(screen.getByRole("radio", { name: "Auto" }).className).not.toContain("border-l");
    fireEvent.click(off);
    expect(onChange).toHaveBeenCalledWith("dark");
  });

  it("renders tabs with aria-selected and the panel edge", () => {
    render(
      <Segmented
        label="Usage view"
        options={[
          { value: "quota", label: "Quota" },
          { value: "stats", label: "Stats" },
        ]}
        role="tab"
        size="panel"
        value="stats"
        onChange={() => undefined}
      />,
    );
    const list = screen.getByRole("tablist", { name: "Usage view" });
    expect(list.className).toContain("border-[var(--color-border-default)]");
    expect(screen.getByRole("tab", { name: "Stats" })).toHaveAttribute("aria-selected", "true");
    const off = screen.getByRole("tab", { name: "Quota" });
    expect(off).toHaveAttribute("aria-selected", "false");
    expect(off.className).toContain("text-[var(--color-text-secondary)]");
  });

  it("keeps one tab stop on the selected radio; arrows, Home and End move and select", () => {
    function Controlled() {
      const [value, setValue] = useState<"auto" | "light" | "dark">("light");
      return (
        <Segmented
          label="Theme"
          options={OPTIONS}
          role="radio"
          size="menu"
          value={value}
          onChange={setValue}
        />
      );
    }
    render(<Controlled />);
    const radio = (name: string) => screen.getByRole("radio", { name });
    expect([radio("Auto"), radio("Light"), radio("Dark")].map((cell) => cell.tabIndex)).toEqual([
      -1, 0, -1,
    ]);
    radio("Light").focus();
    fireEvent.keyDown(radio("Light"), { key: "ArrowRight" });
    expect(radio("Dark")).toHaveAttribute("aria-checked", "true");
    expect(radio("Dark")).toHaveFocus();
    expect(radio("Dark").tabIndex).toBe(0);
    fireEvent.keyDown(radio("Dark"), { key: "ArrowDown" });
    expect(radio("Auto")).toHaveAttribute("aria-checked", "true");
    expect(radio("Auto")).toHaveFocus();
    fireEvent.keyDown(radio("Auto"), { key: "ArrowLeft" });
    expect(radio("Dark")).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(radio("Dark"), { key: "Home" });
    expect(radio("Auto")).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(radio("Auto"), { key: "End" });
    expect(radio("Dark")).toHaveAttribute("aria-checked", "true");
    expect(radio("Dark")).toHaveFocus();
  });

  it("tabs name the panel they control", () => {
    render(
      <Segmented
        idPrefix="usage"
        label="Usage view"
        options={[
          { value: "quota", label: "Quota" },
          { value: "stats", label: "Stats" },
        ]}
        role="tab"
        size="panel"
        value="quota"
        onChange={() => undefined}
      />,
    );
    const quota = screen.getByRole("tab", { name: "Quota" });
    expect(quota).toHaveAttribute("id", segmentedTabId("usage", "quota"));
    expect(quota).toHaveAttribute("aria-controls", segmentedPanelId("usage"));
    expect(screen.getByRole("tab", { name: "Stats" }).tabIndex).toBe(-1);
  });

  it("sizes sheet cells taller than menu cells", () => {
    render(
      <Segmented
        label="Theme"
        options={OPTIONS}
        role="radio"
        size="sheet"
        value="auto"
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole("radio", { name: "Auto" }).className).toContain("py-2.5");
    expect(screen.getByRole("radio", { name: "Auto" }).className).toContain("text-meta");
  });

  it("associates persistent session panels independently and preserves roving activation", () => {
    const onChange = vi.fn();
    render(
      <Segmented
        idPrefix="agent-view"
        separatePanels
        label="Session view"
        role="tab"
        size="session"
        value="chat"
        onChange={onChange}
        options={[
          { value: "terminal", label: "Terminal" },
          { value: "chat", label: "Chat" },
          { value: "widgets", label: "Widgets", count: 0 },
          { value: "artifacts", label: "Artifacts", count: 0 },
        ]}
      />,
    );
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("aria-controls"))).toEqual(
      ["terminal", "chat", "widgets", "artifacts"].map((value) =>
        segmentedPanelId("agent-view", value),
      ),
    );
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1, -1]);
    expect(tabs[0]).toHaveClass("text-[var(--color-text-primary)]");
    expect(tabs[1]).toHaveClass("border-b-2", "border-b-[var(--color-accent)]");
    fireEvent.keyDown(tabs[1], { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("widgets");
    expect(tabs[2]).toHaveFocus();
  });
});
