export const SIDECAR_STARTUP_WINDOW_MS = 5_000;
export const SIDECAR_STARTUP_POLL_MS = 250;

export type SidecarStartupProbe = {
  now(): number;
  sleep(ms: number): Promise<void>;
  paneState(): Promise<"dead" | "alive" | "unknown">;
  listening(): Promise<boolean>;
};

/**
 * Watches a freshly launched sidecar until its startup window closes.
 * Polls every SIDECAR_STARTUP_POLL_MS; the deadline is checked after each
 * poll, so no sleep+poll iteration begins once the window has elapsed and
 * one in flight at the deadline still counts. An "unknown" pane state
 * (unreadable tmux) never yields "dead".
 */
export async function awaitSidecarStartup(
  probe: SidecarStartupProbe,
): Promise<"dead" | "listening" | "alive"> {
  const start = probe.now();
  do {
    await probe.sleep(SIDECAR_STARTUP_POLL_MS);
    const state = await probe.paneState();
    if (state === "dead") return "dead";
    if (state === "alive" && (await probe.listening())) return "listening";
  } while (probe.now() - start < SIDECAR_STARTUP_WINDOW_MS);
  return "alive";
}
