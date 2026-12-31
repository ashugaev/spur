import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EVIDENCE_MAX_BYTES,
  boundListing,
  capEvidence,
  collectIsolatedStartupEvidence,
  extractPaneTokens,
  formatEventTail,
  type StartupEvidenceIo,
  type StartupEvidenceTarget,
} from "../helpers/isolated-startup-evidence.js";

const TARGET: StartupEvidenceTarget = {
  sessionId: "rt-1",
  toolDir: "/root/tools",
  isolatedDaemonTmpDir: "/root/tmp",
  sessionEventLogPath: "/root/data/sessions/rt-1/events.jsonl",
};

function fakeIo(overrides: Partial<StartupEvidenceIo> = {}): StartupEvidenceIo {
  return {
    tmux: async () => "",
    listDir: async () => null,
    exists: () => false,
    readHead: async () => null,
    readTail: async () => null,
    ...overrides,
  };
}

const SECRETS = [
  "sk-ant-api03-short",
  "Bearer abc.def",
  "hunter2",
  "db.internal.example.com",
  "fe80::1ff:fe23:4567:890a",
  "dev@example.com",
  "/home/u/My Documents",
  "secret file.txt",
  "127.0.0.1",
  "4321",
];

const HOSTILE_PANE = [
  "ANTHROPIC_API_KEY=sk-ant-api03-short",
  "Authorization: Bearer abc.def",
  "password: hunter2",
  "connecting to db.internal.example.com and fe80::1ff:fe23:4567:890a",
  "mail dev@example.com",
  "cat '/home/u/My Documents/secret file.txt'",
  "Isolated daemon starting on port 4321",
  "Error: listen EADDRINUSE: address already in use 127.0.0.1:4321",
  "code: 'ERR_MODULE_NOT_FOUND'",
  "Pane is dead (status 1, Thu Dec 6 01:10:22 2026)",
].join("\n");
const OWNER_RECORD = JSON.stringify({ daemon: null, configPath: "/home/u/My Documents" });
const STARTED_EVENT = JSON.stringify({
  event: "daemon.started",
  level: "info",
  message: "Bearer abc.def",
});

describe("isolated startup evidence", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("publishes only allowlisted pane tokens, never secrets, hosts, IPv6, emails or paths", async () => {
    expect(extractPaneTokens(HOSTILE_PANE)).toEqual([
      "isolated-daemon-starting",
      "EADDRINUSE",
      "ERR_MODULE_NOT_FOUND",
      "pane-dead-status-1",
    ]);

    const output = await collectIsolatedStartupEvidence(
      fakeIo({
        tmux: async (args) => (args[0] === "capture-pane" ? HOSTILE_PANE : ""),
        listDir: async (path) =>
          path === TARGET.isolatedDaemonTmpDir
            ? ["spur-isolated-daemon.Ab12Cd"]
            : ["owner.json", "my secret file.txt", "dev@example.com"],
        exists: () => true,
        readHead: async () => OWNER_RECORD,
        readTail: async () => ({ text: `${STARTED_EVENT}\n`, truncated: false }),
      }),
      TARGET,
    );

    for (const secret of SECRETS) expect(output).not.toContain(secret);
    expect(output).toContain("owner daemon slot: null");
    expect(output).toContain("<other>x2");
    expect(output).toContain("daemon.started(info)");
  });

  it("caps listings at 20 names and counts names outside the allowlist", () => {
    const allowed = Array.from({ length: 30 }, (_, index) => `entry-${index + 10}`);
    const listing = boundListing([...allowed, "has space", "a/b", "x".repeat(65)]);

    expect(listing.split(", ").filter((part) => part.startsWith("entry-"))).toHaveLength(20);
    expect(listing).toContain("+10 more");
    expect(listing).toContain("<other>x3");
    expect(listing).toContain("(total 33)");
    expect(listing).not.toContain("has space");
  });

  it("caps event tails and replaces names and levels outside the allowlist", () => {
    const lines = [
      JSON.stringify({ event: "Bad Name", level: "fatal" }),
      ...Array.from({ length: 30 }, (_, index) =>
        JSON.stringify({ event: `daemon.step-${index}`, level: "info" }),
      ),
      JSON.stringify({ event: "session.sidecar.start_rejected", level: "secret" }),
    ];
    const tail = formatEventTail({ text: lines.join("\n"), truncated: false }, 15);

    expect(tail.split(", ")).toHaveLength(15);
    expect(tail.endsWith("session.sidecar.start_rejected(<other>)")).toBe(true);
    expect(formatEventTail({ text: lines.join("\n"), truncated: false }, 50)).toContain(
      "<other>(<other>)",
    );
    expect(
      formatEventTail({ text: lines.join("\n"), truncated: false }, 10, (event) =>
        event.includes("sidecar"),
      ),
    ).toBe("session.sidecar.start_rejected(<other>)");
  });

  it("caps the final evidence at 4096 bytes", async () => {
    expect(Buffer.byteLength(capEvidence("é".repeat(5_000)))).toBeLessThanOrEqual(
      EVIDENCE_MAX_BYTES,
    );

    const names = Array.from({ length: 500 }, (_, index) => `${"n".repeat(60)}${index}`);
    const events = Array.from({ length: 500 }, (_, index) =>
      JSON.stringify({ event: `${"e".repeat(60)}${index}`, level: "info" }),
    ).join("\n");
    const output = await collectIsolatedStartupEvidence(
      fakeIo({
        tmux: async () => Array.from({ length: 200 }, (_, index) => `EABC${index}`).join("\n"),
        listDir: async (path) =>
          path === TARGET.isolatedDaemonTmpDir ? ["spur-isolated-daemon.Ab12Cd"] : names,
        exists: () => true,
        readTail: async () => ({ text: events, truncated: false }),
      }),
      TARGET,
    );

    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(EVIDENCE_MAX_BYTES);
  });

  it("clears its deadline timer when collection finishes first", async () => {
    vi.useFakeTimers();
    await collectIsolatedStartupEvidence(fakeIo(), TARGET, 10_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns at its deadline, aborts a runner that never settles, and leaves no timer", async () => {
    vi.useFakeTimers();
    let runnerSignal: AbortSignal | undefined;
    const pending = collectIsolatedStartupEvidence(
      fakeIo({
        tmux: (_args, signal) => {
          runnerSignal = signal;
          return new Promise<string | null>(() => undefined);
        },
      }),
      TARGET,
      10_000,
    );

    await vi.advanceTimersByTimeAsync(10_000);
    const output = await pending;

    expect(output).toContain("evidence collection timed out");
    expect(runnerSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
