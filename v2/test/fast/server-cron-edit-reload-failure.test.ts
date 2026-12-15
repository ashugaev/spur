import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as EventSources from "../../src/event-sources/index.js";
import { withTimeout } from "../../src/promise-timeout.js";
import { startServer } from "../../src/server.js";
import type * as Triggers from "../../src/triggers.js";
import type { CronJobEditDraft, CronJobsResponse } from "../../src/types.js";
import { cleanupTrackedTempDirs, createTempDir, findFreePort } from "../helpers/common.js";

const sourceStarts = vi.hoisted(() => ({ calls: 0, failOn: new Set<number>() }));

// Wraps every started controller's stop(); the armed target is read at stop() call time so
// controllers started at boot are covered. Armed: the real stop runs, then hangs until release.
const teardownBlock = vi.hoisted(() => {
  const state = {
    targets: new Set<"sources" | "triggers">(),
    entered: Promise.resolve(),
    hold: Promise.resolve(),
    markEntered: () => {},
    release: () => {},
  };
  return {
    arm(...targets: ("sources" | "triggers")[]): void {
      state.targets = new Set(targets);
      state.entered = new Promise<void>((resolve) => {
        state.markEntered = resolve;
      });
      state.hold = new Promise<void>((resolve) => {
        state.release = resolve;
      });
    },
    get entered(): Promise<void> {
      return state.entered;
    },
    release(): void {
      state.release();
      state.targets.clear();
    },
    stop(target: "sources" | "triggers", realStop: () => void | Promise<void>): Promise<void> {
      if (!state.targets.delete(target)) return Promise.resolve(realStop());
      state.markEntered();
      return Promise.resolve(realStop()).then(() => state.hold);
    },
  };
});

vi.mock("../../src/event-sources/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof EventSources>();
  return {
    ...actual,
    startConfiguredSources: async (
      ...args: Parameters<typeof actual.startConfiguredSources>
    ): ReturnType<typeof actual.startConfiguredSources> => {
      sourceStarts.calls += 1;
      if (sourceStarts.failOn.has(sourceStarts.calls)) {
        throw new Error(`injected source start failure #${sourceStarts.calls}`);
      }
      const controller = await actual.startConfiguredSources(...args);
      return { ...controller, stop: () => teardownBlock.stop("sources", controller.stop) };
    },
  };
});

vi.mock("../../src/triggers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Triggers>();
  return {
    ...actual,
    startConfiguredTriggers: (
      ...args: Parameters<typeof actual.startConfiguredTriggers>
    ): ReturnType<typeof actual.startConfiguredTriggers> => {
      const controller = actual.startConfiguredTriggers(...args);
      return { ...controller, stop: () => teardownBlock.stop("triggers", controller.stop) };
    },
  };
});

afterEach(async () => {
  teardownBlock.release();
  sourceStarts.calls = 0;
  sourceStarts.failOn.clear();
  await cleanupTrackedTempDirs();
});

async function boot(): Promise<{
  port: number;
  configPath: string;
  dataDir: string;
  stop: () => Promise<void>;
}> {
  const root = await createTempDir("spur-cron-edit-fail-");
  const repoDir = join(root, "repo");
  const dataDir = join(root, "data");
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const port = await findFreePort();
  const configPath = join(root, "spur.yaml");
  await writeFile(
    configPath,
    [
      "server:",
      "  host: 127.0.0.1",
      `  port: ${port}`,
      `dataDir: ${dataDir}`,
      `worktreeDir: ${join(root, "worktrees")}`,
      "projects:",
      "  demo:",
      `    path: ${repoDir}`,
      "    sources:",
      "      nightly: {type: cron, schedule: '0 3 * * *', runOnStart: false}",
      "    triggers:",
      "      audit:",
      "        source: nightly",
      "        event: cron:tick",
      "        spawn:",
      "          prompt: audit sessions",
    ].join("\n"),
    "utf8",
  );
  const server = await startServer(configPath, { info: () => undefined, warn: () => undefined });
  return { port, configPath, dataDir, stop: () => server.stop() };
}

const editUrl = (port: number) =>
  `http://127.0.0.1:${port}/projects/cron/edit?project=demo&source=nightly&trigger=audit`;

async function patchPrompt(port: number, prompt: string, enabled?: boolean): Promise<Response> {
  const url = editUrl(port);
  const draft = (await (await fetch(url)).json()) as CronJobEditDraft;
  return fetch(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      revision: draft.revision,
      schedule: draft.schedule,
      blocks: [{ ...draft.blocks[0], prompt }],
      enabled,
    }),
  });
}

async function reloadFailures(dataDir: string): Promise<string[]> {
  const text = await readFile(join(dataDir, "events.jsonl"), "utf8");
  return text
    .split("\n")
    .filter((line) => line.includes('"daemon.reload.failed"'))
    .map((line) => (JSON.parse(line) as { message: string }).message);
}

async function runningSource(
  port: number,
): Promise<{ status: number; prompt?: string; enabled?: boolean }> {
  const response = await fetch(`http://127.0.0.1:${port}/projects/cron?project=demo`);
  if (response.status !== 200) return { status: response.status };
  const body = (await response.json()) as CronJobsResponse;
  const { enabled, triggers } = body.projects[0]!.sources[0]!;
  const { action } = triggers[0]!;
  if (action.kind !== "spawn") throw new Error(`expected spawn action, got ${action.kind}`);
  return { status: 200, prompt: action.blocks[0]!.prompt, enabled };
}

describe("PATCH /projects/cron/edit reload failure", () => {
  it("keeps YAML saved, restores previous config and logs once when reload start fails", async () => {
    const { port, configPath, dataDir, stop } = await boot();
    try {
      sourceStarts.failOn.add(sourceStarts.calls + 1);
      const response = await patchPrompt(port, "edited prompt", false);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        saved: true,
        activation: "failed",
        enabled: false,
      });
      expect(await readFile(configPath, "utf8")).toContain("edited prompt");
      expect(await (await fetch(editUrl(port))).json()).toMatchObject({ enabled: false });
      expect(await runningSource(port)).toEqual({
        status: 200,
        prompt: "audit sessions",
        enabled: true,
      });
      const failures = await reloadFailures(dataDir);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain("previous config restored");
    } finally {
      await stop();
    }
  });

  it("logs only the rollback failure when rollback also fails and stays responsive", async () => {
    const { port, configPath, dataDir, stop } = await boot();
    try {
      sourceStarts.failOn.add(sourceStarts.calls + 1);
      sourceStarts.failOn.add(sourceStarts.calls + 2);
      const response = await patchPrompt(port, "edited prompt");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ saved: true, activation: "failed" });
      expect(await readFile(configPath, "utf8")).toContain("edited prompt");
      const failures = await reloadFailures(dataDir);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain("rollback failed");
      expect((await runningSource(port)).status).toBe(200);
    } finally {
      await stop();
    }
  });
});

async function expectBlockedTeardownBounded(
  targets: ("sources" | "triggers")[],
  events: string[],
  clockStepBackMs = 0,
): Promise<void> {
  const { port, dataDir, stop } = await boot();
  let patchPromise: Promise<Response> | undefined;
  try {
    const url = editUrl(port);
    const draft = (await (await fetch(url)).json()) as CronJobEditDraft;
    teardownBlock.arm(...targets);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    patchPromise = fetch(url, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        revision: draft.revision,
        schedule: draft.schedule,
        blocks: [{ ...draft.blocks[0], prompt: "edited prompt" }],
      }),
    });
    await teardownBlock.entered;
    expect((await fetch(`http://127.0.0.1:${port}/info`)).status).toBe(503);
    // One shared 180s deadline: the source bound expires at 180s, leaving the trigger stop
    // a 0ms budget whose timer is armed only after that advance settles, so advance 1ms
    // (not runOnlyPendingTimers: it fires a second full 180s stop timer too).
    if (clockStepBackMs > 0) {
      await vi.advanceTimersByTimeAsync(60_000);
      vi.setSystemTime(Date.now() - clockStepBackMs);
      await vi.advanceTimersByTimeAsync(120_000);
    } else {
      await vi.advanceTimersByTimeAsync(180_000);
    }
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    const response = await withTimeout(patchPromise, 5_000, "reload did not settle");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ saved: true, activation: "applied" });
    expect((await fetch(`http://127.0.0.1:${port}/info`)).status).toBe(200);
    expect((await runningSource(port)).prompt).toBe("edited prompt");
    const log = await readFile(join(dataDir, "events.jsonl"), "utf8");
    for (const event of events) expect(log).toContain(`"${event}"`);
  } finally {
    vi.useRealTimers();
    teardownBlock.release();
    await withTimeout(patchPromise ?? Promise.resolve(), 5_000, "patch did not settle").catch(
      () => undefined,
    );
    await stop();
  }
}

describe("PATCH /projects/cron/edit with blocked teardown", () => {
  it("returns applied and restores readiness when old source stop never settles", async () => {
    await expectBlockedTeardownBounded(["sources"], ["daemon.reload.sources_stop_timeout"]);
  });

  it("returns applied and restores readiness when old trigger stop never settles", async () => {
    await expectBlockedTeardownBounded(["triggers"], ["daemon.reload.stop_timeout"]);
  });

  it.each([
    { name: "without a clock step", stepBackMs: 0 },
    { name: "across a backward wall-clock step", stepBackMs: 100_000 },
  ])(
    "shares one 180s teardown deadline when both stops never settle, $name",
    async ({ stepBackMs }) => {
      await expectBlockedTeardownBounded(
        ["sources", "triggers"],
        ["daemon.reload.sources_stop_timeout", "daemon.reload.stop_timeout"],
        stepBackMs,
      );
    },
  );
});
