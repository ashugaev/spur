import { describe, expect, it } from "vitest";
import {
  mapVoiceRect,
  placeVoiceSlots,
  supportedVoiceStyle,
} from "@/lib/snippets/snippet-voice-layout";

describe("trusted voice placement", () => {
  const viewport = { width: 400, height: 300 };
  const rail = { x: 350, y: 150, width: 32, height: 108 };
  it("maps frame content coordinates through borders and axis-aligned scale", () => {
    const content = { x: 12, y: 22, width: 320, height: 240 };
    expect(mapVoiceRect(rail, viewport, content, [])).toEqual({
      x: 292,
      y: 142,
      width: 25.6,
      height: 86.4,
    });
  });
  it("waits for a matching viewport after either dimension changes before placing scaled slots", () => {
    const region = document.createElement("div");
    const frame = document.createElement("iframe");
    region.append(frame);
    document.body.append(region);
    Object.defineProperties(frame, {
      clientWidth: { value: 400 },
      clientHeight: { value: 300 },
      offsetWidth: { value: 400 },
      offsetHeight: { value: 300 },
    });
    frame.style.transform = "matrix(0.8, 0, 0, 0.8, 0, 0)";
    frame.getBoundingClientRect = () => new DOMRect(0, 0, 320, 240);
    const layout = {
      sequence: 1,
      viewport,
      slots: [{ target: "composer", rect: rail }],
      receivedAt: 100,
    };

    try {
      expect(
        placeVoiceSlots(frame, region, { ...layout, viewport: { ...viewport, width: 399 } }, 100),
      ).toEqual([]);
      expect(
        placeVoiceSlots(frame, region, { ...layout, viewport: { ...viewport, height: 299 } }, 100),
      ).toEqual([]);
      expect(placeVoiceSlots(frame, region, layout, 100)).toEqual([
        { target: "composer", rect: rail },
      ]);
    } finally {
      region.remove();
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
