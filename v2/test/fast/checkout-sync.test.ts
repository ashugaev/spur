import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  CheckoutState,
  CheckoutSyncGit,
  MutationResult,
  ProbeResult,
  PushResult,
  ScanResult,
} from "../../src/checkout-sync-git.js";
import {
  runCheckoutSyncTick,
  type CheckoutSyncProject,
  type RunCheckoutSyncTickDeps,
} from "../../src/checkout-sync.js";
import { createTempDir } from "../helpers/common.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const STATE: CheckoutState = {
  headSha: SHA_A,
  branch: "feature",
  localSha: null,
  originSha: SHA_B,
  root: "/repo",
};

interface Harness {
  clock: { now: number };
  calls: string[];
  fences: [number, number][];
  inFence: boolean;
  noticeInFence: boolean[];
  notices: string[];
  events: string[];
  probe: ProbeResult;
  tree: string;
  scan: ScanResult;
  push: PushResult;
  reset: MutationResult;
  scannerAvailable: boolean;
  live: string[];
  unresolved: string[];
  statePath: string;
  git: CheckoutSyncGit;
  tick: (projects?: CheckoutSyncProject[]) => Promise<void>;
  readState: () => {
    checkouts: Record<
      string,
      {
        notified: string[];
        hold?: { reason: string };
        pushed: unknown[];
        pushAttempts: number;
        changedAborts: number;
      }
    >;
  };
}

const PROJECT: CheckoutSyncProject = {
  id: "sp",
  path: "/repo",
  defaultBranch: "main",
  intervalMinutes: 30,
};

async function harness(statePath?: string): Promise<Harness> {
  const dir = await createTempDir("spur-checkout-sync-");
  const path = statePath ?? join(dir, "checkout-sync-state.json");
  const h = {
    clock: { now: Date.parse("2026-01-01T00:00:00Z") },
    calls: [] as string[],
    fences: [] as [number, number][],
    inFence: false,
    noticeInFence: [] as boolean[],
    notices: [] as string[],
    events: [] as string[],
    probe: { kind: "rescue", state: STATE } as ProbeResult,
    tree: "t1",
    scan: { kind: "clean" } as ScanResult,
    push: { ok: true } as PushResult,
    reset: { kind: "done", skippedLinks: [] } as MutationResult,
    scannerAvailable: true,
    live: [] as string[],
    unresolved: [] as string[],
    statePath: path,
  } as Harness;
  let commits = 0;
  h.git = {
    probe: async () => {
      h.calls.push("probe");
      return h.probe;
    },
    snapshotTree: async () => h.tree,
    scannerAvailable: async () => h.scannerAvailable,
    createRescueCommit: async () => {
      h.calls.push("commit");
      commits += 1;
      return commits.toString(16).padStart(40, "0");
    },
    createRescueRef: async () => {
      h.calls.push("ref");
    },
    scan: async () => {
      h.calls.push("scan");
      return h.scan;
    },
    push: async () => {
      h.calls.push("push");
      return h.push;
    },
    align: async () => {
      h.calls.push("align");
      return { kind: "done", skippedLinks: [] };
    },
    reset: async (_path, _branch, _state, _tree, isLive) => {
      h.calls.push("reset");
      if (await isLive()) return { kind: "skip", reason: "live_session" };
      return h.reset;
    },
  };
  const deps = (projects: CheckoutSyncProject[]): RunCheckoutSyncTickDeps => ({
    now: () => h.clock.now,
    projects,
    statePath: path,
    realpath: (value) => (value.startsWith("/alias") ? "/repo" : value),
    listLiveWorktreePaths: async () => ({ roots: h.live, unresolved: h.unresolved }),
    withMutationFence: async (_root, run) => {
      const start = h.calls.length;
      h.inFence = true;
      try {
        return await run();
      } finally {
        h.inFence = false;
        h.fences.push([start, h.calls.length]);
      }
    },
    git: h.git,
    notify: async (_projectId, text) => {
      h.noticeInFence.push(h.inFence);
      h.notices.push(text);
    },
    log: (event) => {
      h.events.push(event);
    },
  });
  h.tick = (projects = [PROJECT]) => runCheckoutSyncTick(deps(projects));
  h.readState = () => JSON.parse(readFileSync(path, "utf8"));
  return h;
}

async function advance(h: Harness, ms: number): Promise<void> {
  h.clock.now += ms;
  await h.tick();
}

const count = (h: Harness, call: string): number => h.calls.filter((name) => name === call).length;

describe("checkout sync tick", () => {
  it("respects interval and opt-in", async () => {
    const h = await harness();
    await h.tick([]);
    expect(h.calls).toEqual([]);
    expect(existsSync(h.statePath)).toBe(false);

    h.probe = { kind: "clean_equal" };
    await h.tick();
    expect(count(h, "probe")).toBe(1);
    await advance(h, 29 * MINUTE);
    expect(count(h, "probe")).toBe(1);
    await advance(h, 2 * MINUTE);
    expect(count(h, "probe")).toBe(2);
  });

  it("skips while a live session uses the checkout", async () => {
    const h = await harness();
    h.live = ["/repo"];
    await h.tick();
    expect(h.calls).toEqual([]);
    expect(h.events).toEqual(["project.checkout_sync.skipped"]);
    expect(h.notices).toEqual([]);
  });

  it("rechecks live sessions at the write boundary", async () => {
    const h = await harness();
    const probe = h.git.probe;
    h.git.probe = async (path, branch) => {
      const result = await probe(path, branch);
      h.live = ["/repo"];
      return result;
    };
    await h.tick();
    expect(count(h, "reset")).toBe(1);
    expect(h.notices).toEqual([]);
    expect(h.events).toEqual(["project.checkout_sync.skipped"]);
    expect(h.readState().checkouts["/repo"]?.changedAborts).toBe(0);
  });

  it("holds the fence across fetch, push and mutation", async () => {
    const h = await harness();
    await h.tick();
    expect(h.fences).toHaveLength(1);
    const [start, end] = h.fences[0] ?? [0, 0];
    expect(h.calls.slice(start, end)).toEqual(["probe", "commit", "ref", "scan", "push", "reset"]);

    const align = await harness();
    align.probe = { kind: "align", state: STATE };
    await align.tick();
    expect(align.calls.slice(...(align.fences[0] ?? [0, 0]))).toEqual(["probe", "align"]);
  });

  it("sends notices after the fence is released", async () => {
    const h = await harness();
    h.scan = { kind: "leak" };
    await h.tick();
    expect(h.notices).toHaveLength(1);
    expect(h.noticeInFence).toEqual([false]);
    expect(h.readState().checkouts["/repo"]?.notified).toEqual(["held:scan_leak"]);
  });

  it("skips for a live session whose checkout root could not be resolved", async () => {
    const h = await harness();
    h.unresolved = ["/repo/packages/app"];
    await h.tick();
    expect(h.calls).toEqual([]);
    expect(h.events).toEqual(["project.checkout_sync.skipped"]);

    const gone = await harness();
    gone.unresolved = ["/repo/renamed/pkg"];
    await gone.tick();
    expect(gone.calls).toEqual([]);

    const other = await harness();
    other.unresolved = ["/repo-other/app"];
    await other.tick();
    expect(count(other, "probe")).toBe(1);
  });

  it("syncs a shared path once", async () => {
    const h = await harness();
    h.probe = { kind: "clean_equal" };
    await h.tick([
      { ...PROJECT, id: "sp-review", path: "/alias/review" },
      { ...PROJECT, id: "sp", path: "/repo" },
    ]);
    expect(count(h, "probe")).toBe(1);
    expect(h.events).toEqual(["project.checkout_sync.skipped"]);
    expect(Object.keys(h.readState().checkouts)).toEqual(["/repo"]);
  });

  it("holds and notices once per reason", async () => {
    const h = await harness();
    h.scan = { kind: "leak" };
    await h.tick();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/^Checkout sync sp: local work kept at refs\/spur-rescue\/sp\//);
    expect(h.notices[0]).toContain("secret scan found a possible secret");
    expect(count(h, "ref")).toBe(1);
    expect(count(h, "push")).toBe(0);
    expect(count(h, "reset")).toBe(0);

    await advance(h, 31 * MINUTE);
    h.tree = "t2";
    await advance(h, 31 * MINUTE);
    expect(h.notices).toHaveLength(1);
    expect(count(h, "ref")).toBe(1);
    expect(count(h, "push")).toBe(0);
    expect(h.readState().checkouts["/repo"]?.hold?.reason).toBe("scan_leak");
  });

  it("caps pushes and changed aborts", async () => {
    const pushes = await harness();
    pushes.push = { ok: false, message: "rejected" };
    for (let index = 0; index < 5; index += 1) await advance(pushes, 31 * MINUTE);
    expect(count(pushes, "push")).toBe(3);
    expect(pushes.notices).toHaveLength(1);
    expect(pushes.notices[0]).toContain("push to origin failed 3 times");
    expect(pushes.readState().checkouts["/repo"]?.hold?.reason).toBe("push_failed");

    await advance(pushes, 24 * HOUR);
    expect(count(pushes, "push")).toBe(4);
    await advance(pushes, 31 * MINUTE);
    expect(count(pushes, "push")).toBe(4);
    expect(pushes.notices).toHaveLength(1);

    const aborts = await harness();
    aborts.reset = { kind: "changed" };
    for (let index = 0; index < 5; index += 1) await advance(aborts, 31 * MINUTE);
    expect(count(aborts, "reset")).toBe(3);
    expect(aborts.notices).toHaveLength(1);
    expect(aborts.notices[0]).toContain("checkout kept changing during sync");
    expect(aborts.readState().checkouts["/repo"]?.hold?.reason).toBe("unstable");
  });

  it("survives restart without repeats", async () => {
    const first = await harness();
    first.scan = { kind: "leak" };
    await first.tick();
    expect(first.notices).toHaveLength(1);

    const second = await harness(first.statePath);
    second.clock.now = first.clock.now + 31 * MINUTE;
    second.scan = { kind: "leak" };
    await second.tick();
    expect(second.notices).toEqual([]);
    expect(second.calls.filter((call) => call !== "probe")).toEqual([]);

    const third = await harness(first.statePath);
    third.clock.now = first.clock.now + 2 * HOUR;
    third.probe = { kind: "clean_equal" };
    await third.tick();
    expect(third.readState().checkouts["/repo"]?.notified).toEqual([]);

    const fourth = await harness(first.statePath);
    fourth.clock.now = first.clock.now + 4 * HOUR;
    fourth.scan = { kind: "leak" };
    await fourth.tick();
    expect(fourth.notices).toHaveLength(1);
  });

  it("retries after scanner installed", async () => {
    const h = await harness();
    h.scan = { kind: "scanner_missing" };
    h.scannerAvailable = false;
    await h.tick();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain("gitleaks not found");

    await advance(h, 31 * MINUTE);
    expect(count(h, "scan")).toBe(1);

    h.scannerAvailable = true;
    h.scan = { kind: "clean" };
    await advance(h, 31 * MINUTE);
    expect(count(h, "push")).toBe(1);
    expect(count(h, "reset")).toBe(1);
    expect(h.notices).toHaveLength(2);
    expect(h.notices[1]).toMatch(/^Checkout sync sp: local work saved to branch rescue\/sp\//);
    expect(h.readState().checkouts["/repo"]?.hold).toBeUndefined();
  });

  it("resumes reset after push", async () => {
    const h = await harness();
    h.reset = { kind: "changed" };
    await h.tick();
    expect(count(h, "push")).toBe(1);
    expect(h.readState().checkouts["/repo"]?.pushed).toHaveLength(1);

    h.reset = { kind: "done", skippedLinks: [] };
    await advance(h, 31 * MINUTE);
    expect(count(h, "push")).toBe(1);
    expect(count(h, "reset")).toBe(2);
    expect(h.notices).toHaveLength(1);

    const held = await harness();
    held.reset = { kind: "changed" };
    for (let index = 0; index < 3; index += 1) await advance(held, 31 * MINUTE);
    expect(held.readState().checkouts["/repo"]?.hold?.reason).toBe("unstable");
    expect(count(held, "push")).toBe(1);

    await advance(held, 24 * HOUR);
    expect(count(held, "push")).toBe(1);

    held.tree = "t2";
    held.calls.length = 0;
    await advance(held, 24 * HOUR);
    expect(held.calls.filter((call) => call !== "probe")).toEqual([
      "commit",
      "scan",
      "ref",
      "push",
      "reset",
    ]);
  });
});
