"use client";

import { useEffect, useMemo, useRef } from "react";
import { startPoller, type PollOutcome } from "@/lib/poller";

export type PollLoad = (signal: AbortSignal) => Promise<PollOutcome>;
export type PollRefresh = (() => Promise<void>) & { recover: () => Promise<void> };

// Single-flight poll on the shared poller: runs `load` on mount, then again
// after each run settles (backoff on "failed", hidden pause unless opted in).
// The returned refresh aborts the in-flight run and starts a fresh one now — a
// mutation's follow-up read never waits behind a slow poll. A new `load`
// identity or unmount aborts the in-flight run; `load` must drop its result
// when `signal.aborted` and return "ok" for an aborted run. Recovery coalesces
// browser/backend signals without weakening mutation refresh supersession.
export function usePoll(
  load: PollLoad,
  intervalMs: number,
  hiddenIntervalMs?: number,
): PollRefresh {
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const recoveryRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    const poller = startPoller({ intervalMs, hiddenIntervalMs, run: load });
    refreshRef.current = poller.refresh;
    recoveryRef.current = poller.recover;
    return () => poller.stop();
  }, [load, intervalMs, hiddenIntervalMs]);

  return useMemo(
    () =>
      Object.assign(() => refreshRef.current(), {
        recover: () => recoveryRef.current(),
      }),
    [],
  );
}
