import { describe, expect, it, vi } from "vitest";
import {
  mapVoiceRect,
  placeVoiceSlots,
  supportedVoiceStyle,
} from "@/lib/snippets/snippet-voice-layout";

function setGeometry(node: HTMLElement, width: number, height: number, scale = 1) {
  Object.defineProperties(node, {
    clientWidth: { configurable: true, value: width },
    clientHeight: { configurable: true, value: height },
    offsetWidth: { configurable: true, value: width },
    offsetHeight: { configurable: true, value: height },
  });
  node.getBoundingClientRect = () => new DOMRect(0, 0, width * scale, height * scale);
}

describe("trusted voice placement", () => {
  const viewport = { width: 400, height: 300 };
  const rail = { x: 350, y: 150, width: 32, height: 108 };
  const layout = {
    sequence: 1,
    viewport,
    slots: [{ target: "composer", rect: rail }],
    receivedAt: 100,
  };
  it("maps frame content coordinates through borders and axis-aligned scale", () => {
    const content = { x: 12, y: 22, width: 320, height: 240 };
    expect(mapVoiceRect(rail, viewport, content, [])).toEqual({
      x: 292,
      y: 142,
      width: 25.6,
      height: 86.4,
    });
  });
  it("tolerates one pixel of rounding and rejects larger viewport mismatches on either axis", () => {
    const region = document.createElement("div");
    const frame = document.createElement("iframe");
    region.append(frame);
    document.body.append(region);
    setGeometry(frame, 400, 300, 0.8);
    frame.style.transform = "matrix(0.8, 0, 0, 0.8, 0, 0)";

    try {
      for (const axis of ["width", "height"] as const) {
        for (const delta of [-1, 1]) {
          const rounded = { ...layout, viewport: { ...viewport, [axis]: viewport[axis] + delta } };
          expect(placeVoiceSlots(frame, region, rounded, 100)).toHaveLength(1);
          const stale = {
            ...layout,
            viewport: { ...viewport, [axis]: viewport[axis] + delta * 2 },
          };
          expect(placeVoiceSlots(frame, region, stale, 100)).toEqual([]);
        }
      }
      expect(placeVoiceSlots(frame, region, layout, 100)).toEqual([
        { target: "composer", rect: rail },
      ]);
    } finally {
      region.remove();
    }
  });
  it("clips at the modal and its descendants while escaping only ancestor overflow", () => {
    const ancestor = document.createElement("div");
    const dialog = document.createElement("dialog");
    const region = document.createElement("div");
    const frame = document.createElement("iframe");
    ancestor.append(dialog);
    dialog.append(region);
    region.append(frame);
    document.body.append(ancestor);
    dialog.open = true;
    for (const node of [ancestor, dialog, region]) node.style.overflow = "hidden";
    setGeometry(ancestor, 400, 200);
    for (const node of [dialog, region, frame]) setGeometry(node, 400, 300);

    let modal = false;
    const matches = dialog.matches.bind(dialog);
    const modalSelector = vi
      .spyOn(dialog, "matches")
      .mockImplementation((selector) => (selector === ":modal" ? modal : matches(selector)));
    try {
      expect(placeVoiceSlots(frame, region, layout, 100)).toEqual([]);
      vi.stubGlobal("CSS", { supports: (condition: string) => condition === "selector(:modal)" });
      expect(placeVoiceSlots(frame, region, layout, 100)).toEqual([]);
      modal = true;
      expect(placeVoiceSlots(frame, region, layout, 100)).toEqual([
        { target: "composer", rect: rail },
      ]);
      for (const node of [region, dialog]) {
        setGeometry(node, 400, 200);
        expect(placeVoiceSlots(frame, region, layout, 100)).toEqual([]);
        setGeometry(node, 400, 300);
      }
      ancestor.style.transform = "matrix(1, 0.1, 0, 1, 0, 0)";
      expect(placeVoiceSlots(frame, region, layout, 100)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      modalSelector.mockRestore();
      ancestor.remove();
    }
  });
  it("hides partial rails at visual viewport and ancestor clips", () => {
    const content = { x: 0, y: 0, width: 400, height: 300 };
    expect(mapVoiceRect(rail, viewport, content, [{ ...content, height: 250 }])).toBeNull();
    expect(mapVoiceRect(rail, viewport, { ...content, width: 0 }, [])).toBeNull();
  });
  it("rejects rotation, skew, perspective, masks and hidden ancestors", () => {
    for (const style of [
      { transform: "matrix(1, 0.1, 0, 1, 0, 0)" },
      { transform: "matrix(-1, 0, 0, 1, 0, 0)" },
      { transform: "matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)" },
      { perspective: "100px" },
      { clipPath: "circle(50%)" },
      { maskImage: "url(mask.svg)" },
      { visibility: "hidden" },
    ])
      expect(supportedVoiceStyle(style as CSSStyleDeclaration)).toBe(false);
    expect(
      supportedVoiceStyle({ transform: "matrix(0.8, 0, 0, 0.8, 10, 20)" } as CSSStyleDeclaration),
    ).toBe(true);
  });
});
