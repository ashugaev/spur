import type * as ChildProcess from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConcurrencyGate } from "../../src/concurrency-gate.js";
import type * as RuntimeTmux from "../../src/runtime-tmux.js";
import type { SessionService } from "../../src/session-service.js";
import { parseSessionSummaryQuery } from "../../src/session-summary.js";
import { SessionTransitions } from "../../src/session-transitions.js";
import type * as Todo from "../../src/todo.js";
import type { SessionRecord } from "../../src/types.js";
import {
  createTmuxSessionMock,
  disposeSessionServiceHarness,
  getTmuxSessionPresenceMock,
  killTmuxSessionMock,
  listSessionsMock,
  loadSessionServiceModule,
  logSpurEventMock,
  readSessionMock,
  resetSessionServiceHarness,
  runningSession,
  sendMessageToTmuxMock,
  sessionMetadataModule,
  sessionServiceInternals,
  TEST_DATA_DIR,
  writeSessionMock,
} from "../helpers/session-service-harness.js";

const execFileAsync = vi.hoisted(() =>
  vi.fn<(file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>(),
);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  execFile: Object.assign(
    vi.fn(() => {
      throw new Error("Unexpected child process");
    }),
    {
      [promisify.custom]: execFileAsync,
    },
  ),
}));

const diagnostic =
  "Session status detection failed: tmux list-windows failed: The operation was aborted";
const id = "retained-probe";
let service: SessionService;
let metadata: ReturnType<typeof sessionMetadataModule>;

function journal() {
  return new SessionTransitions(TEST_DATA_DIR)
    .query({ kinds: ["state", "status"] })
    .entries.filter((edge) => edge.sessionId === id)
    .map(({ kind, from, to }) => [kind, from, to]);
}

function seed(fields: Partial<SessionRecord> = {}) {
  const record = runningSession({
    id,
    worktree: false,
    worktreePath: join(TEST_DATA_DIR, "fixture-workspace"),
    status: "stopped",
    stopReason: "manual_pause",
    ...fields,
  });
  metadata.writeSession(TEST_DATA_DIR, record);
  return record;
}

function retain(record: SessionRecord) {
  metadata.writeSession(TEST_DATA_DIR, {
    ...record,
    error: diagnostic,
    errorSource: "runtime_probe",
  });
}

function assertRetained(status: SessionRecord["status"]) {
  expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
    status,
    error: diagnostic,
    errorSource: "runtime_probe",
  });
}

function summary() {
  const query = parseSessionSummaryQuery(new URLSearchParams({ scope: "all" }));
  return service.listSummary(query, [], new AbortController().signal);
}

async function complete() {
  return service.complete(
    id,
    { skipPrCheck: true, skipRuntimeTeardown: true },
    {
      retainInList: true,
      todoActor: { kind: "human", origin: "cli" },
    },
  );
}

function suspendAttentionSweep() {
  const internals = service as unknown as {
    computeClaudeAccountsView(): Promise<unknown[]>;
    enrichFullView(record: SessionRecord): Promise<unknown>;
  };
  let enter: () => void = () => {};
  let release: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(internals, "computeClaudeAccountsView").mockImplementationOnce(async () => {
    enter();
    await held;
    return [];
  });
  const enrich = vi.spyOn(internals, "enrichFullView");
  const polling = sessionServiceInternals(service).pollAttentionStates(true);
  return { entered, release, enrich, polling };
}

beforeEach(async () => {
  await resetSessionServiceHarness(() => []);
  metadata = sessionMetadataModule();
  readSessionMock.mockImplementation(metadata.readSession);
  writeSessionMock.mockImplementation(metadata.writeSession);
  listSessionsMock.mockImplementation(metadata.listSessions);
  const actualTodo = await vi.importActual<typeof Todo>("../../src/todo.js");
  const todo = await import("../../src/todo.js");
  vi.mocked(todo.ensureTodoLedger).mockImplementation(actualTodo.ensureTodoLedger);
  const runtime = await vi.importActual<typeof RuntimeTmux>("../../src/runtime-tmux.js");
  execFileAsync.mockReset().mockImplementation(async (file, args) => {
    if (file !== "tmux" || !args.includes("list-windows"))
      throw new Error(`Unexpected child command: ${file} ${args.join(" ")}`);
    throw Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
  });
  await runtime.refreshTmuxFleetSnapshot();
  getTmuxSessionPresenceMock.mockImplementation(runtime.getTmuxSessionPresence);
  const { SessionService } = await loadSessionServiceModule();
  service = new SessionService("/unused/spur.yaml", undefined, { deferBackgroundLoops: true });
});

afterEach(async () => {
  try {
    expect(createTmuxSessionMock).not.toHaveBeenCalled();
    expect(killTmuxSessionMock).not.toHaveBeenCalled();
    expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
  } finally {
    service.dispose();
    await disposeSessionServiceHarness();
  }
});

it("does not journal false errors on three real slots writes and background classification", async () => {
  retain(seed());
  for (const title of ["First", "Second", "Third"]) {
    await service.updateSlots(id, { title });
    await sessionServiceInternals(service).runDashboardCacheTick();
    assertRetained("stopped");
    expect(journal()).toEqual([
      ["status", null, "stopped"],
      ["state", null, "stopped"],
    ]);
  }
  expect(writeSessionMock.mock.calls.filter(([, row]) => row.slots?.title)).toHaveLength(3);
});

it("does not journal false errors on completion interim writes", async () => {
  retain(seed());
  await service.get(id);
  const before = journal().length;
  const writes: [SessionRecord["status"], SessionRecord["todoLedgerVersion"]][] = [];
  writeSessionMock.mockImplementation((dir: string, row: SessionRecord) => {
    metadata.writeSession(dir, row);
    writes.push([row.status, row.todoLedgerVersion]);
  });
  await complete();
  assertRetained("completed");
  expect(writes).toContainEqual(["stopped", 1]);
  expect(writes).toContainEqual(["completed", 1]);
  expect(journal().slice(before)).toEqual([["status", "stopped", "completed"]]);
});

it("does not publish an error from a summary snapshot queued before completion", async () => {
  retain(seed());
  const gate = (service as unknown as { fullListGate: ConcurrencyGate }).fullListGate;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The gate reserves a slot synchronously when run is called.
  const blockers = Array.from({ length: 8 }, () => gate.run(() => held));
  const run = vi.spyOn(gate, "run");
  try {
    const pending = summary();
    expect(run).toHaveBeenCalledTimes(1);
    await complete();
    assertRetained("completed");
    const afterCommit = journal();
    expect(afterCommit).toContainEqual(["status", "stopped", "completed"]);
    release();
    const page = await pending;
    const afterSummary = journal();
    const row = page.sessions.find((candidate) => candidate.id === id);
    const detail = await service.get(id);
    const current = (await summary()).sessions.find((candidate) => candidate.id === id);
    expect.soft(row).toMatchObject({ status: "completed", state: "stopped" });
    expect.soft(detail).toMatchObject({ status: "completed", state: "stopped", error: diagnostic });
    expect.soft(current).toMatchObject({ status: "completed", state: "stopped" });
    expect(afterSummary).toEqual(afterCommit);
    expect(journal()).toEqual(afterCommit);
  } finally {
    release();
    await Promise.all(blockers);
    run.mockRestore();
  }
});

it("does not publish from a named hold captured by attention before completion", async () => {
  const record = seed();
  const namedDiagnostic = diagnostic.replace(
    "tmux list-windows",
    "Resource readout retained-probe--hold: tmux list-windows",
  );
  metadata.writeSession(TEST_DATA_DIR, { ...record, error: namedDiagnostic, errorSource: "other" });
  expect(await service.get(id)).toMatchObject({ status: "stopped", state: "stopped" });
  const before = journal();
  const sweep = suspendAttentionSweep();
  try {
    await sweep.entered;
    await complete();
    const atCommit = journal();
    expect(atCommit).toEqual([...before, ["status", "stopped", "completed"]]);
    sweep.release();
    await sweep.polling;
    expect(journal()).toEqual(atCommit);
    expect(sweep.enrich).not.toHaveBeenCalled();
    expect(await service.get(id)).toMatchObject({
      status: "completed",
      state: "stopped",
      error: namedDiagnostic,
    });
    expect(journal()).toEqual(atCommit);
    expect(metadata.readSession(TEST_DATA_DIR, id)).toMatchObject({
      status: "completed",
      error: namedDiagnostic,
      errorSource: "other",
    });
  } finally {
    sweep.release();
    await sweep.polling;
  }
});

it.each(["deleted", "unreadable"] as const)(
  "continues the attention sweep after a captured record is %s",
  async (condition) => {
    const record = seed();
    const later = { ...record, id: "later", createdAt: "2026-03-18T09:00:00.000Z" };
    metadata.writeSession(TEST_DATA_DIR, later);
    const sweep = suspendAttentionSweep();
    try {
      await sweep.entered;
      readSessionMock.mockImplementation((dir: string, sessionId: string) => {
        if (sessionId !== id) return metadata.readSession(dir, sessionId);
        if (condition === "deleted") return null;
        throw new Error("Unreadable record");
      });
      sweep.release();
      await sweep.polling;
      expect(sweep.enrich.mock.calls.map(([input]) => input.id)).toEqual([later.id]);
      if (condition === "unreadable") {
        expect(logSpurEventMock).toHaveBeenCalledWith(
          TEST_DATA_DIR,
          expect.objectContaining({
            event: "session.attention_monitor.session_failed",
            sessionId: id,
            message: expect.stringContaining("Unreadable record"),
          }),
        );
      }
    } finally {
      sweep.release();
      await sweep.polling;
    }
  },
);

it.each([
  { error: "Provider request failed", errorSource: "other" as const },
  {
    error: diagnostic,
    errorSource: "runtime_probe" as const,
    serverErrorAt: "2026-03-18T10:04:00Z",
  },
])(
  "keeps independent failure as an error in the journal and read paths $error",
  async (failure) => {
    const record = seed();
    metadata.writeSession(TEST_DATA_DIR, { ...record, ...failure, stopReason: "runtime_lost" });
    expect(journal()).toContainEqual(["state", "stopped", "error"]);
    await sessionServiceInternals(service).runDashboardCacheTick();
    expect((await summary()).sessions.find((row) => row.id === id)).toMatchObject({
      state: "error",
    });
    expect(await service.get(id)).toMatchObject({ state: "error" });
    expect(journal().at(-1)).toEqual(["state", "stopped", "error"]);
  },
);
