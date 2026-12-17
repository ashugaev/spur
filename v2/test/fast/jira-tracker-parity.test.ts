import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as Timers from "node:timers";
import { afterEach, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { startConfiguredBacklogs } from "../../src/backlog/index.js";
import { loadConfig } from "../../src/config.js";
import { EventBus } from "../../src/event-bus.js";
import { startConfiguredSources } from "../../src/event-sources/index.js";
import type { SpurEvent } from "../../src/event-sources/types.js";
import {
  readAvailableBacklogItems,
  readPendingSpawnWork,
  readWorkItemLifecycles,
  readWorkItemRegistry,
} from "../../src/metadata.js";
import { startConfiguredTriggers } from "../../src/triggers.js";
import { createTempDir } from "../helpers/common.js";

// Both pollers import node:timers before the test clock is installed.
vi.mock("node:timers", async (importOriginal) => ({
  ...(await importOriginal<typeof Timers>()),
  setInterval: (tick: () => void, ms: number) => globalThis.setInterval(tick, ms),
  clearInterval: (timer: NodeJS.Timeout) => globalThis.clearInterval(timer),
}));

const sourceQuery = "project = OPS";
const backlogQuery = "project = OPS AND status = Ready";
const issue = (id: number, key: string) => ({ id: String(id), key, fields: { summary: " Fix " } });
const previous = issue(900, "OPS-6");
const current = issue(901, "OPS-7");
const next = issue(902, "OPS-8");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function fixture(mode: "connection" | "both" | "startup") {
  const dataDir = await createTempDir("jira-parity-");
  const path = join(dataDir, "config.yaml");
  const startup = mode === "startup";
  const project = {
    path: dataDir,
    sources: {
      issues: {
        type: "jira",
        baseUrl: "https://jira.invalid",
        email: "bot@example.invalid",
        token: "fixture-only",
        ...(mode === "connection" ? {} : { query: sourceQuery }),
        maxResults: startup ? 20 : 7,
        ...(startup ? { runOnStart: true, emitExisting: true } : {}),
      },
    },
    backlog: {
      ready: {
        source: "issues",
        query: backlogQuery,
        intervalMs: 90_000,
        runOnStart: startup,
        spawn: { prompt: "IGNORED" },
      },
    },
  };
  function configure(withTrigger: boolean) {
    const pick = {
      source: "issues",
      event: "jira:work_item.new",
      spawn: { prompt: "{{key}}|{{externalId}}|{{repo}}|{{number}}|{{title}}|{{url}}" },
    };
    const test = { ...project, triggers: withTrigger ? { pick } : {} };
    writeFileSync(path, stringify({ dataDir, projects: { test } }));
    return loadConfig(path);
  }

  const config = configure(mode === "both");
  vi.useFakeTimers();
  const pages = { source: [previous], backlog: [next, current], failBacklog: false };
  if (startup) {
    pages.source = Array.from({ length: 12 }, (_, i) => issue(100 + i, `OPS-${i + 1}`));
    pages.source.push(issue(200, "DEV-1"));
  }
  const requests: string[] = [];
  const unexpected: string[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const { searchParams } = url;
    const query = searchParams.get("jql");
    const backlog = query === backlogQuery;
    if (
      url.origin + url.pathname !== "https://jira.invalid/rest/api/3/search/jql" ||
      request.method !== "GET" ||
      (query !== backlogQuery && query !== sourceQuery) ||
      searchParams.get("fields") !== "summary" ||
      searchParams.get("maxResults") !==
        String(backlog ? 100 : project.sources.issues.maxResults) ||
      searchParams.has("nextPageToken")
    ) {
      unexpected.push(String(url));
      return new Response(null, { status: 400 });
    }
    requests.push(query);
    if (backlog && pages.failBacklog) return new Response(null, { status: 503 });
    return Response.json({
      issues: backlog ? pages.backlog : pages.source,
      nextPageToken: "later",
    });
  });

  const seen = () => readWorkItemRegistry(dataDir, "test", "issues");
  const observations: { event: SpurEvent; seen: Set<string> }[] = [];
  const spawn = vi.fn(async () => ({ id: `fixture-${observations.length}`, status: "running" }));
  async function start() {
    const bus = new EventBus();
    // EventBus catches listener failures. Capture the synchronous snapshot and assert after delivery.
    bus.subscribe((event) => observations.push({ event, seen: new Set(seen()) }));
    const triggers = startConfiguredTriggers({
      config,
      bus,
      sessionService: { spawn, getTriggerBirth: vi.fn() } as never,
      autoPing: { setConfiguredRouteAuthorities: vi.fn() } as never,
    });
    const sources = await startConfiguredSources({
      config,
      bus,
      listSessions: async () => [],
      getSession: async () => null,
    });
    const backlogs = startConfiguredBacklogs({ config });
    return async () => {
      backlogs.stop();
      await sources.stop();
      await triggers.stop();
    };
  }
  let stop = await start();
  return {
    configure,
    pages,
    requests,
    observations,
    spawn,
    seen,
    backlog: () => readAvailableBacklogItems(dataDir, "test", "ready"),
    claims: () => readWorkItemLifecycles(dataDir, "test", "issues"),
    pending: () => readPendingSpawnWork(dataDir),
    async restart() {
      await stop();
      stop = await start();
    },
    async close() {
      await stop();
      expect(unexpected).toEqual([]);
    },
  };
}

it("keeps a queryless Jira connection backlog-only, even with a legacy backlog.spawn", async () => {
  const f = await fixture("connection");
  try {
    await vi.advanceTimersByTimeAsync(89_999);
    expect(f.requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.requests).toEqual([backlogQuery]);
    expect(f.backlog()).toMatchObject([
      { externalId: "902", key: "OPS-8", position: 0 },
      { externalId: "901", key: "OPS-7", position: 1 },
    ]);
    expect(f.observations).toEqual([]);
    expect(f.seen().size).toBe(0);
    expect(f.claims().size).toBe(0);
    expect(f.spawn).not.toHaveBeenCalled();
    expect(() => f.configure(true)).toThrow("unsupported event");
  } finally {
    await f.close();
  }
});

it("records before emit, preserves Jira templates and keeps backlog IDs out of restart claims", async () => {
  const f = await fixture("both");
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.requests).toEqual([sourceQuery]);
    expect(f.seen()).toEqual(new Set(["OPS#OPS-6"]));
    expect(f.observations).toEqual([]);
    f.pages.source.push(current);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.observations).toHaveLength(1);
    expect(f.observations[0]?.seen.has("OPS#OPS-7")).toBe(true);
    expect(f.observations[0]?.event).toMatchObject({
      name: "jira:work_item.new",
      sourceId: "issues",
      projectId: "test",
      occurrenceId: expect.stringMatching(/.+/),
    });
    const url = "https://jira.invalid/browse/OPS-7";
    expect(f.spawn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        prompt: `OPS-7|OPS#OPS-7|OPS|7|Fix|${url}`,
        slots: { links: [{ label: "pr", url }] },
      }),
      expect.objectContaining({ triggerBirthKey: expect.any(String) }),
    );
    expect(f.claims().get("OPS#OPS-7")).toMatchObject({ state: "running", sessionId: "fixture-1" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.requests).toEqual([sourceQuery, sourceQuery, backlogQuery]);
    const rows = f.backlog();
    expect(rows.map((row) => row.externalId)).toEqual(["902", "901"]);
    expect(f.seen().has("OPS#OPS-8")).toBe(false);

    await f.restart();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.observations).toHaveLength(1);
    expect(f.spawn).toHaveBeenCalledTimes(1);
    f.pages.source.push(next);
    f.pages.failBacklog = true;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.backlog()).toEqual(rows);
    expect(f.claims().get("OPS#OPS-8")).toMatchObject({ state: "running", sessionId: "fixture-2" });
    f.pages.failBacklog = false;
    f.pages.backlog = [];
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.backlog()).toEqual([]);
    expect(f.requests.filter((q) => q === backlogQuery)).toHaveLength(3);
    expect(f.requests.filter((q) => q === sourceQuery)).toHaveLength(6);
    expect(f.seen()).toEqual(new Set(["OPS#OPS-6", "OPS#OPS-7", "OPS#OPS-8"]));
    expect(f.observations).toHaveLength(2);
    expect(f.spawn).toHaveBeenCalledTimes(2);
    expect(f.pending().size).toBe(0);
  } finally {
    await f.close();
  }
});

it("runs both startup polls once and persists even the suppressed tail across restart", async () => {
  const f = await fixture("startup");
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect([...f.requests].sort()).toEqual([sourceQuery, backlogQuery]);
    expect(f.observations).toHaveLength(11);
    expect(f.observations.at(-1)?.event.data).toMatchObject({ key: "DEV-1" });
    expect(f.seen().size).toBe(13);
    await f.restart();
    await vi.advanceTimersByTimeAsync(0);
    expect([...f.requests].sort()).toEqual([sourceQuery, sourceQuery, backlogQuery, backlogQuery]);
    expect(f.observations).toHaveLength(11);
  } finally {
    await f.close();
  }
});
