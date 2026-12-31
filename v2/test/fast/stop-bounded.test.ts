import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stopBounded } from "../../src/server.js";

const controllerWith = (
  stop: () => void | Promise<void>,
): { stop: () => void | Promise<void> } => ({
  stop,
});

describe("stopBounded", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns without reporting when stop() completes before the timeout", async () => {
    const report = vi.fn();
    const stop = vi.fn().mockResolvedValue(undefined);
    await stopBounded(controllerWith(stop), 180_000, "triggers.stop", report);
    expect(stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("abandons a hung stop() at the timeout and reports the reason without throwing", async () => {
    const report = vi.fn();
    const stop = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    const settled = stopBounded(controllerWith(stop), 180_000, "triggers.stop", report);
    await vi.advanceTimersByTimeAsync(180_000);
    await expect(settled).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledExactlyOnceWith("triggers.stop timeout");
  });

  it("does not report before the timeout elapses", async () => {
    const report = vi.fn();
    const stop = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    void stopBounded(controllerWith(stop), 180_000, "triggers.stop", report);
    await vi.advanceTimersByTimeAsync(179_999);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports an Error rejection from stop() and swallows it", async () => {
    const report = vi.fn();
    const stop = vi.fn().mockRejectedValue(new Error("teardown blew up"));
    await expect(
      stopBounded(controllerWith(stop), 180_000, "triggers.stop", report),
    ).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledExactlyOnceWith("teardown blew up");
  });

  it("stringifies a non-Error rejection from stop()", async () => {
    const report = vi.fn();
    const stop = vi.fn().mockRejectedValue("plain string failure");
    await stopBounded(controllerWith(stop), 180_000, "triggers.stop", report);
    expect(report).toHaveBeenCalledExactlyOnceWith("plain string failure");
  });

  it("resolves without reporting when stop() is synchronous and returns void", async () => {
    const report = vi.fn();
    const stop = vi.fn();
    await stopBounded(controllerWith(stop), 180_000, "sources.stop", report);
    expect(stop).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it("reports a synchronous throw from stop() instead of throwing", async () => {
    const report = vi.fn();
    const stop = vi.fn(() => {
      throw new Error("sync boom");
    });
    await expect(
      stopBounded(controllerWith(stop), 180_000, "sources.stop", report),
    ).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledExactlyOnceWith("sync boom");
  });
});
