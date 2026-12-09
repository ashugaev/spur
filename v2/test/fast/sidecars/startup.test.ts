import { describe, expect, it } from "vitest";
import {
  awaitSidecarStartup,
  SIDECAR_STARTUP_POLL_MS,
  SIDECAR_STARTUP_WINDOW_MS,
  type SidecarStartupProbe,
} from "../../../src/sidecars/startup.js";

type PaneState = "dead" | "alive" | "unknown";

function fakeProbe(options: {
  pane: (call: number) => PaneState;
  listening?: (call: number) => boolean;
  paneCostMs?: number;
}) {
  let now = 0;
  const calls = { pane: 0, listening: 0 };
  const probe: SidecarStartupProbe = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    paneState: async () => {
      calls.pane += 1;
      now += options.paneCostMs ?? 0;
      return options.pane(calls.pane);
    },
    listening: async () => {
      calls.listening += 1;
      return options.listening?.(calls.listening) ?? false;
    },
  };
  return { probe, calls };
}

describe("awaitSidecarStartup", () => {
  it("polls a quiet live pane for the whole window", async () => {
    const { probe, calls } = fakeProbe({ pane: () => "alive" });
    await expect(awaitSidecarStartup(probe)).resolves.toBe("alive");
    expect(calls.pane).toBe(SIDECAR_STARTUP_WINDOW_MS / SIDECAR_STARTUP_POLL_MS);
    expect(calls.pane).toBe(20);
  });

  it("reports a pane that dies on the last poll", async () => {
    const { probe } = fakeProbe({ pane: (call) => (call === 20 ? "dead" : "alive") });
    await expect(awaitSidecarStartup(probe)).resolves.toBe("dead");
  });

  it("returns at the first poll that sees a listener", async () => {
    const { probe, calls } = fakeProbe({ pane: () => "alive", listening: (call) => call === 2 });
    await expect(awaitSidecarStartup(probe)).resolves.toBe("listening");
    expect(calls.pane).toBe(2);
  });

  it("never reports dead for an unreadable pane", async () => {
    const { probe } = fakeProbe({ pane: () => "unknown" });
    await expect(awaitSidecarStartup(probe)).resolves.toBe("alive");
  });

  it("skips the listener probe for dead and unknown panes", async () => {
    const dead = fakeProbe({ pane: () => "dead" });
    await awaitSidecarStartup(dead.probe);
    expect(dead.calls.listening).toBe(0);
    const unknown = fakeProbe({ pane: () => "unknown" });
    await awaitSidecarStartup(unknown.probe);
    expect(unknown.calls.listening).toBe(0);
  });

  it("ends at the deadline when one probe takes the whole window", async () => {
    const { probe, calls } = fakeProbe({
      pane: () => "alive",
      paneCostMs: SIDECAR_STARTUP_WINDOW_MS,
    });
    await expect(awaitSidecarStartup(probe)).resolves.toBe("alive");
    expect(calls.pane).toBe(1);
  });

  it("counts a dead verdict from a poll begun before the deadline", async () => {
    const { probe, calls } = fakeProbe({
      pane: () => "dead",
      paneCostMs: SIDECAR_STARTUP_WINDOW_MS,
    });
    await expect(awaitSidecarStartup(probe)).resolves.toBe("dead");
    expect(calls.pane).toBe(1);
  });
});
