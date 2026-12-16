export type PollOutcome = "ok" | "failed";

const MAX_BACKOFF_FACTOR = 8;

// Delay between a settled run and the next start: doubles per consecutive
// failure, never shorter than the last run took, capped at 8x the base.
export function nextPollDelayMs(intervalMs: number, failures: number, durationMs: number): number {
  return Math.min(
    intervalMs * MAX_BACKOFF_FACTOR,
    Math.max(intervalMs * 2 ** failures, durationMs),
  );
}

export interface Poller {
  // Aborts the in-flight run and runs now, visible or not. Resolves when that run settles.
  refresh(): Promise<void>;
  // Recovery signals share one replacement read until it settles.
  recover(): Promise<void>;
  // Never aborts. In flight: one follow-up run starts after settle. Hidden: runs on visible.
  request(): void;
  stop(): void;
}

export interface PollerOptions {
  intervalMs: number;
  hiddenIntervalMs?: number;
  run: (signal: AbortSignal) => Promise<PollOutcome>;
}

export function isHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

// Single-flight scheduling with backoff. Hidden documents pause by default;
// an explicit hidden cadence also enables immediate browser recovery reads.
export function startPoller({ intervalMs, hiddenIntervalMs, run }: PollerOptions): Poller {
  let stopped = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let lastDurationMs = 0;
  let lastSettledAt: number | null = null;
  let followUp = false;
  let recovery: { hidden: boolean; promise: Promise<void> } | null = null;

  const paused = () => isHidden() && hiddenIntervalMs === undefined;
  const delayMs = () =>
    nextPollDelayMs(
      isHidden() ? (hiddenIntervalMs ?? intervalMs) : intervalMs,
      failures,
      lastDurationMs,
    );

  const arm = () => {
    clearTimeout(timer);
    timer = undefined;
    if (stopped || controller || paused() || lastSettledAt === null) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        if (!stopped && !controller && !paused()) void execute();
      },
      Math.max(0, lastSettledAt + delayMs() - Date.now()),
    );
  };

  const execute = async (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    controller?.abort();
    const current = new AbortController();
    controller = current;
    const startedAt = Date.now();
    let outcome: PollOutcome;
    try {
      outcome = await run(current.signal);
    } catch {
      outcome = "failed";
    }
    if (controller !== current) return;
    controller = null;
    failures = outcome === "ok" ? 0 : failures + 1;
    lastDurationMs = Date.now() - startedAt;
    lastSettledAt = Date.now();
    if (stopped) return;
    if (followUp && !paused()) {
      followUp = false;
      void execute();
      return;
    }
    arm();
  };

  // Recovery signals share one replacement read; visibility changes supersede it.
  const recover = (): Promise<void> => {
    const hidden = isHidden();
    if (recovery?.hidden === hidden) return recovery.promise;
    const current = { hidden, promise: Promise.resolve() };
    current.promise = Promise.resolve()
      .then(() => {
        if (stopped || recovery !== current) return;
        followUp = false;
        return execute();
      })
      .finally(() => {
        if (recovery === current) recovery = null;
      });
    recovery = current;
    return current.promise;
  };

  const onVisibilityChange = () => {
    if (stopped) return;
    if (isHidden()) {
      clearTimeout(timer);
      timer = undefined;
      if (hiddenIntervalMs !== undefined) {
        recovery = null;
        controller?.abort();
        controller = null;
        lastSettledAt = Date.now();
        arm();
      }
      return;
    }
    if (hiddenIntervalMs !== undefined) {
      void recover();
      return;
    }
    if (controller) return;
    if (followUp || lastSettledAt === null || Date.now() - lastSettledAt >= delayMs()) {
      followUp = false;
      void execute();
      return;
    }
    arm();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  const onRecovery = () => {
    void recover();
  };
  if (hiddenIntervalMs !== undefined && typeof window !== "undefined") {
    window.addEventListener("pageshow", onRecovery);
    window.addEventListener("online", onRecovery);
  }
  if (!paused()) void execute();

  return {
    refresh: () => {
      recovery = null;
      return stopped ? Promise.resolve() : execute();
    },
    recover,
    request: () => {
      if (stopped) return;
      if (controller || paused()) {
        followUp = true;
        return;
      }
      void execute();
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      controller?.abort();
      controller = null;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (hiddenIntervalMs !== undefined && typeof window !== "undefined") {
        window.removeEventListener("pageshow", onRecovery);
        window.removeEventListener("online", onRecovery);
      }
    },
  };
}
