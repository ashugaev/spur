import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";

function Harness(
  props: Pick<Parameters<typeof useAnchoredMenu>[0], "onClose" | "getAnchorRect" | "preferredSide">,
) {
  const { containerRef, buttonRef, menuRef, menuStyle } = useAnchoredMenu({
    open: true,
    contentDeps: [],
    ...props,
  });
  return (
    <div ref={containerRef}>
      <button aria-label="Trigger" ref={buttonRef}>
        Trigger
      </button>
      <div ref={menuRef} role="menu" style={menuStyle}>
        Menu
      </div>
    </div>
  );
}

afterEach(() => vi.restoreAllMocks());

describe("anchored menu rectangle ownership", () => {
  function mockRects() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute("role") === "menu"
        ? new DOMRect(0, 0, 180, 100)
        : new DOMRect(100, 200, 20, 20);
    });
  }

  it("keeps trigger-start/above defaults and inside/outside/Escape ownership", () => {
    mockRects();
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const menu = screen.getByRole("menu");
    expect(menu.style.left).toBe("100px");
    expect(menu.style.top).toBe("92px");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Trigger" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("uses the supplied rectangle through viewport flip, clamp and resize", () => {
    mockRects();
    let anchor = new DOMRect(-20, window.innerHeight - 16, 200, 32);
    const getAnchorRect = () => anchor;
    render(<Harness onClose={vi.fn()} preferredSide="below" getAnchorRect={getAnchorRect} />);
    const menu = screen.getByRole("menu");
    expect(menu.style.left).toBe("8px");
    expect(menu.style.top).toBe(`${window.innerHeight - 124}px`);
    anchor = new DOMRect(window.innerWidth - 40, 40, 200, 32);
    fireEvent.resize(window);
    expect(menu.style.left).toBe(`${window.innerWidth - 188}px`);
    expect(menu.style.top).toBe("80px");
  });
});
