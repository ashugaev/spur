import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubSourceConfig, WorkItemLifecycleRecord } from "../../src/types.js";
import type { SourceStartDeps } from "../../src/event-sources/types.js";

const recordWorkItemMock = vi.fn();
const lifecycles = new Map<string, WorkItemLifecycleRecord>();
const recordWorkItemLifecycleMock = vi.fn(
  (_dataDir: string, _projectId: string, _sourceId: string, record: WorkItemLifecycleRecord) => {
    lifecycles.set(record.externalId, record);
  },
);

vi.mock("../../src/metadata.js", () => ({
  recordWorkItem: recordWorkItemMock,
  readWorkItemLifecycles: () => new Map(lifecycles),
  recordWorkItemLifecycle: recordWorkItemLifecycleMock,
}));

const { emitWorkItemBacklog, WORK_ITEM_FIRST_POLL_EMIT_CAP } =
  await import("../../src/event-sources/work-item-backlog.js");

interface Candidate {
  repo: string;
  externalId: string;
  data: { id: string };
}

function makeCandidate(repo: string, n: number): Candidate {
  const externalId = `${repo}#${n}`;
  return { repo, externalId, data: { id: externalId } };
}

function makeDeps(emitExisting: boolean): {
  deps: SourceStartDeps<GitHubSourceConfig>;
  emit: ReturnType<typeof vi.fn>;
} {
  const emit = vi.fn();
  const config: GitHubSourceConfig = {
    type: "github",
    intervalMs: 1000,
    emitExisting,
    runOnStart: false,
  };
  const deps: SourceStartDeps<GitHubSourceConfig> = {
    sourceId: "src-id",
    projectId: "proj-id",
    dataDir: "/tmp/data",
    config,
    emit,
    signal: new AbortController().signal,
    logger: {},
    resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
  };
  return { deps, emit };
}

describe("emitWorkItemBacklog", () => {
  beforeEach(() => {
    recordWorkItemMock.mockReset();
    recordWorkItemLifecycleMock.mockClear();
    lifecycles.clear();
    vi.useRealTimers();
  });

  it("re-emits a due item once per poll and never an item absent from the poll", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-10T08:00:00.000Z") });
    const { deps, emit } = makeDeps(true);
    const seen = new Set<string>(["acme/api#1", "acme/api#2", "acme/api#3", "acme/api#4"]);
    const base = {
      url: "https://github.com/acme/api/pull/1",
      title: "t",
      repo: "acme/api",
      autoClose: false,
      createdAt: "2026-12-10T07:00:00.000Z",
    };
    const due = "2026-12-10T07:59:00.000Z";
    // #1 partial desk due; #2 closed (absent from the poll) and due;
    // #3 retry not yet due; #4 budget spent.
    lifecycles.set("acme/api#1", {
      ...base,
      externalId: "acme/api#1",
      number: 1,
      state: "running",
      sessionId: "s1",
      attempts: 1,
      retryAt: due,
    });
    lifecycles.set("acme/api#2", {
      ...base,
      externalId: "acme/api#2",
      number: 2,
      state: "failed",
      error: "x",
      retryAt: due,
    });
    lifecycles.set("acme/api#3", {
      ...base,
      externalId: "acme/api#3",
      number: 3,
      state: "failed",
      error: "x",
      retryAt: "2026-12-10T09:00:00.000Z",
    });
    lifecycles.set("acme/api#4", {
      ...base,
      externalId: "acme/api#4",
      number: 4,
      state: "failed",
      error: "x",
      attempts: 3,
      retryAt: due,
    });
    const poll = [
      makeCandidate("acme/api", 1),
      makeCandidate("acme/api", 1),
      makeCandidate("acme/api", 3),
      makeCandidate("acme/api", 4),
    ];

    emitWorkItemBacklog(deps, "work-item:new", seen, poll);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("work-item:new", { id: "acme/api#1" });
    expect(lifecycles.get("acme/api#1")).toMatchObject({
      attempts: 2,
      retryAt: "2026-12-10T08:08:00.000Z",
    });
    expect(lifecycles.get("acme/api#2")).toMatchObject({ retryAt: due });
    expect(recordWorkItemMock).not.toHaveBeenCalled();

    for (let index = 0; index < 3; index += 1) {
      vi.advanceTimersByTime(60_000);
      emitWorkItemBacklog(deps, "work-item:new", seen, poll);
    }
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("skips items already in seen on subsequent polls", () => {
    const { deps, emit } = makeDeps(true);
    const seen = new Set<string>(["acme/api#1", "acme/api#2"]);
    const candidates = [makeCandidate("acme/api", 1), makeCandidate("acme/api", 3)];

    emitWorkItemBacklog(deps, "work-item:new", seen, candidates);

    expect(recordWorkItemMock).toHaveBeenCalledTimes(1);
    expect(recordWorkItemMock).toHaveBeenCalledWith("/tmp/data", "proj-id", "src-id", "acme/api#3");
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("work-item:new", { id: "acme/api#3" });
  });

  it("suppresses every candidate on first poll when emitExisting is false", () => {
    const { deps, emit } = makeDeps(false);
    const seen = new Set<string>();
    const candidates = [
      makeCandidate("acme/api", 1),
      makeCandidate("acme/api", 2),
      makeCandidate("acme/api", 3),
    ];

    emitWorkItemBacklog(deps, "work-item:new", seen, candidates);

    expect(recordWorkItemMock).toHaveBeenCalledTimes(3);
    expect(emit).not.toHaveBeenCalled();
    expect(seen.size).toBe(3);
  });

  it("emits up to WORK_ITEM_FIRST_POLL_EMIT_CAP per repo on first poll when emitExisting", () => {
    expect(WORK_ITEM_FIRST_POLL_EMIT_CAP).toBe(10);
    const { deps, emit } = makeDeps(true);
    const seen = new Set<string>();
    const candidates = Array.from({ length: 12 }, (_, i) => makeCandidate("acme/api", i));

    emitWorkItemBacklog(deps, "work-item:new", seen, candidates);

    expect(recordWorkItemMock).toHaveBeenCalledTimes(12);
    expect(emit).toHaveBeenCalledTimes(WORK_ITEM_FIRST_POLL_EMIT_CAP);
  });

  it("tracks the cap per repo independently", () => {
    const { deps, emit } = makeDeps(true);
    const seen = new Set<string>();
    const candidates = [
      ...Array.from({ length: 7 }, (_, i) => makeCandidate("acme/api", i)),
      ...Array.from({ length: 5 }, (_, i) => makeCandidate("acme/web", i)),
    ];

    emitWorkItemBacklog(deps, "work-item:new", seen, candidates);

    expect(emit).toHaveBeenCalledTimes(12);
    const repos = emit.mock.calls.map(([, d]) => (d as Candidate["data"]).id.split("#")[0]);
    expect(repos.filter((r) => r === "acme/api")).toHaveLength(7);
    expect(repos.filter((r) => r === "acme/web")).toHaveLength(5);
  });

  it("does not leak seen state across repos", () => {
    const { deps, emit } = makeDeps(false);
    const seen = new Set<string>(["acme/api#1"]);
    const candidates = [makeCandidate("acme/api", 2), makeCandidate("acme/web", 1)];

    emitWorkItemBacklog(deps, "work-item:new", seen, candidates);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("work-item:new", { id: "acme/api#2" });
    expect(seen.has("acme/web#1")).toBe(true);
  });

  it("records suppressed first-poll items so later polls do not re-emit them", () => {
    const { deps, emit } = makeDeps(false);
    const seen = new Set<string>();
    const firstBatch = [makeCandidate("acme/api", 1), makeCandidate("acme/api", 2)];

    emitWorkItemBacklog(deps, "work-item:new", seen, firstBatch);
    expect(emit).not.toHaveBeenCalled();
    expect(seen.has("acme/api#1")).toBe(true);
    expect(seen.has("acme/api#2")).toBe(true);

    emit.mockClear();
    recordWorkItemMock.mockClear();
    const secondBatch = [makeCandidate("acme/api", 1), makeCandidate("acme/api", 3)];
    emitWorkItemBacklog(deps, "work-item:new", seen, secondBatch);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("work-item:new", { id: "acme/api#3" });
    expect(recordWorkItemMock).toHaveBeenCalledTimes(1);
    expect(recordWorkItemMock).toHaveBeenCalledWith("/tmp/data", "proj-id", "src-id", "acme/api#3");
  });
});
