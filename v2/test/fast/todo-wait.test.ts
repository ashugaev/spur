import { describe, expect, it } from "vitest";
import {
  TODO_HOLD_REMINDER_INTERVAL_MS,
  TODO_WAIT_RETRY_MS,
  heldExternalItems,
  planTodoHoldWake,
  pruneTodoHoldWakes,
  resolveSessionWait,
  todoHoldWakeMessage,
  type HeldExternalItem,
  type SessionWaitLookup,
  type TodoWaitResolution,
} from "../../src/todo-wait.js";
import type {
  SessionRecord,
  TodoActor,
  TodoEvent,
  TodoHoldWakeState,
  TodoItemProjection,
  TodoProjection,
} from "../../src/types.js";

type Rec = Pick<SessionRecord, "id" | "status" | "stopReason"> & { handoffSourceId?: string };

function lookup(
  records: Rec[],
  options: {
    archived?: string[];
    inFlight?: string[];
    archivedRecords?: Rec[];
  } = {},
): SessionWaitLookup {
  return {
    live: (id) => records.find((record) => record.id === id),
    successors: (id) => records.filter((record) => record.handoffSourceId === id),
    archivedSuccessors: (id) =>
      (options.archivedRecords ?? []).filter((record) => record.handoffSourceId === id),
    archived: (id) => options.archived?.includes(id) ?? false,
    inFlight: (id) => options.inFlight?.includes(id) ?? false,
  };
}

describe("resolution rules", () => {
  const rows: Array<[string, Rec["status"], Rec["stopReason"] | undefined, string | null]> = [
    ["completed", "completed", undefined, "completed"],
    ["killed", "killed", undefined, "killed"],
    ["user pause", "stopped", "manual_pause", "stopped"],
    ["paused", "paused", undefined, "stopped"],
    ["stale park", "stopped", "stale_timeout", null],
    ["memory shed", "stopped", "memory_shed", null],
    ["token budget", "stopped", "token_budget", null],
    ["runtime lost", "stopped", "runtime_lost", null],
    ["stopped, no reason", "stopped", undefined, null],
    ["errored", "errored", undefined, null],
    ["running", "running", undefined, null],
    ["spawning", "spawning", undefined, null],
    ["budget limited", "budget_limited", undefined, null],
  ];
  for (const [name, status, stopReason, outcome] of rows) {
    it(`${name}: ${outcome ?? "not resolved"}`, () => {
      const result = resolveSessionWait(
        "t",
        lookup([{ id: "t", status, ...(stopReason ? { stopReason } : {}) }]),
      );
      expect(result).toEqual(outcome ? { resolved: true, outcome } : { resolved: false });
    });
  }

  it("archived and missing resolve", () => {
    expect(resolveSessionWait("t", lookup([], { archived: ["t"] }))).toEqual({
      resolved: true,
      outcome: "archived",
    });
    expect(resolveSessionWait("t", lookup([]))).toEqual({ resolved: true, outcome: "missing" });
  });

  it("settled lifecycle operation does not block", () => {
    expect(
      resolveSessionWait("t", lookup([{ id: "t", status: "completed" }], { inFlight: [] })),
    ).toEqual({ resolved: true, outcome: "completed" });
  });
});

describe("follows the handoff chain", () => {
  it("is unresolved while a successor runs and resolves when it completes", () => {
    const source: Rec = { id: "a", status: "stopped", stopReason: "manual_pause" };
    const running = lookup([source, { id: "b", status: "running", handoffSourceId: "a" }]);
    expect(resolveSessionWait("a", running)).toEqual({ resolved: false });
    const done = lookup([source, { id: "b", status: "completed", handoffSourceId: "a" }]);
    expect(resolveSessionWait("a", done)).toEqual({ resolved: true, outcome: "completed" });
  });

  it("traverses a completed intermediate: A->B(completed)->C(running) is unresolved", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "b", status: "completed", handoffSourceId: "a" },
      { id: "c", status: "running", handoffSourceId: "b" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({ resolved: false });
    records[2] = { id: "c", status: "completed", handoffSourceId: "b" };
    expect(resolveSessionWait("a", lookup(records))).toEqual({
      resolved: true,
      outcome: "completed",
    });
  });

  it("a rolled-back successor is ignored while another one runs", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "b", status: "killed", handoffSourceId: "a" },
      { id: "b2", status: "running", handoffSourceId: "a" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({ resolved: false });
  });

  it("a user-killed intermediate with a running successor is not resolved", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "b", status: "killed", handoffSourceId: "a" },
      { id: "c", status: "running", handoffSourceId: "b" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({ resolved: false });
    records[2] = { id: "c", status: "completed", handoffSourceId: "b" };
    expect(resolveSessionWait("a", lookup(records))).toEqual({
      resolved: true,
      outcome: "completed",
    });
  });

  it("an archived sibling with a running descendant keeps a resolved live branch unresolved", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "d", status: "completed", handoffSourceId: "a" },
      { id: "e", status: "completed", handoffSourceId: "d" },
      { id: "c", status: "running", handoffSourceId: "b" },
    ];
    const archivedRecords: Rec[] = [{ id: "b", status: "completed", handoffSourceId: "a" }];
    expect(resolveSessionWait("a", lookup(records, { archivedRecords }))).toEqual({
      resolved: false,
    });
    records[3] = { id: "c", status: "completed", handoffSourceId: "b" };
    expect(resolveSessionWait("a", lookup(records, { archivedRecords }))).toEqual({
      resolved: true,
      outcome: "completed",
    });
  });

  it("a reopened running source stays unresolved whatever its successors did", () => {
    const records: Rec[] = [
      { id: "a", status: "running" },
      { id: "d", status: "completed", handoffSourceId: "a" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({ resolved: false });
    const archivedRecords: Rec[] = [{ id: "b", status: "completed", handoffSourceId: "a" }];
    records.push({ id: "c", status: "running", handoffSourceId: "b" });
    expect(resolveSessionWait("a", lookup(records, { archivedRecords }))).toEqual({
      resolved: false,
    });
  });

  it("a completed successor with no successor of its own resolves", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "b", status: "completed", handoffSourceId: "a" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({
      resolved: true,
      outcome: "completed",
    });
  });

  it("follows a chain of successors", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "b", status: "stopped", stopReason: "manual_pause", handoffSourceId: "a" },
      { id: "c", status: "running", handoffSourceId: "b" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({ resolved: false });
    records[2] = { id: "c", status: "paused", handoffSourceId: "b" };
    expect(resolveSessionWait("a", lookup(records))).toEqual({
      resolved: true,
      outcome: "stopped",
    });
  });

  it("two successors, one killed and one running: not resolved", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "b", status: "killed", handoffSourceId: "a" },
      { id: "c", status: "running", handoffSourceId: "a" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({ resolved: false });
  });

  it("two live successors resolve only when both chains resolve", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "b", status: "paused", handoffSourceId: "a" },
      { id: "c", status: "errored", handoffSourceId: "a" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({ resolved: false });
  });

  it("survives a successor cycle without resolving", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause", handoffSourceId: "b" },
      { id: "b", status: "stopped", stopReason: "manual_pause", handoffSourceId: "a" },
    ];
    expect(resolveSessionWait("a", lookup(records))).toEqual({ resolved: false });
  });
});

describe("in-flight handoff, reopen or lifecycle operation is unresolved", () => {
  it("never resolves a user stop while the session or a successor is in flight", () => {
    const records: Rec[] = [
      { id: "a", status: "stopped", stopReason: "manual_pause" },
      { id: "b", status: "stopped", stopReason: "manual_pause", handoffSourceId: "a" },
    ];
    expect(resolveSessionWait("a", lookup(records, { inFlight: ["a"] }))).toEqual({
      resolved: false,
    });
    expect(resolveSessionWait("a", lookup(records, { inFlight: ["b"] }))).toEqual({
      resolved: false,
    });
    expect(resolveSessionWait("b", lookup(records))).toEqual({
      resolved: true,
      outcome: "stopped",
    });
  });
});

const actor: TodoActor = { kind: "human", origin: "cli" };

function event(type: "item_held" | "item_resumed", eventId: string, at: string): TodoEvent {
  return type === "item_held"
    ? {
        version: 1,
        eventId,
        sessionId: "h",
        at,
        actor,
        type,
        itemId: "i1",
        reason: "r",
        blocker: { kind: "external" },
      }
    : { version: 1, eventId, sessionId: "h", at, actor, type, itemId: "i1" };
}

function projection(items: Array<Partial<TodoItemProjection> & { id: string }>): TodoProjection {
  return {
    revision: "r",
    status: "held",
    counts: { total: items.length, open: 0, held: 0, completed: 0, cancelled: 0 },
    finishOverrides: [],
    items: items.map((item) => ({
      text: "Do it",
      status: "open",
      added: { reason: "r", actor, at: "2026-12-01T00:00:00.000Z" },
      history: [],
      ...item,
    })),
  };
}

const HELD_AT = "2026-12-01T00:00:00.000Z";
const heldAtMs = Date.parse(HELD_AT);

function item(waitFor?: HeldExternalItem["waitFor"], heldAt = HELD_AT): HeldExternalItem {
  return {
    itemId: "i1",
    text: "Do it",
    reason: "waiting",
    heldAt,
    holdEventId: "hold-1",
    ...(waitFor ? { waitFor } : {}),
  };
}

const resolved: TodoWaitResolution = {
  target: { kind: "session", sessionId: "t" },
  outcome: "completed",
};
const waitItem = item([{ kind: "session", sessionId: "t" }]);

describe("heldExternalItems", () => {
  it("reads the current hold event and wait targets of external holds only", () => {
    const waitFor = [{ kind: "pr" as const, url: "https://github.com/o/r/pull/1" }];
    const heldEvent = event("item_held", "hold-2", HELD_AT);
    const list = heldExternalItems(
      projection([
        {
          id: "i1",
          status: "held",
          latestTransition: {
            type: "held",
            reason: "r",
            blocker: { kind: "external", waitFor },
            actor,
            at: HELD_AT,
          },
          history: [heldEvent],
        },
        {
          id: "i2",
          status: "held",
          latestTransition: {
            type: "held",
            reason: "r",
            blocker: { kind: "human", requiredAction: "x" },
            actor,
            at: HELD_AT,
          },
          history: [heldEvent],
        },
        { id: "i3", status: "open" },
      ]),
    );
    expect(list).toEqual([
      { itemId: "i1", text: "Do it", reason: "r", heldAt: HELD_AT, holdEventId: "hold-2", waitFor },
    ]);
  });
});

describe("caps attempts and spaces retries", () => {
  it("plans a wake once the target resolved, never before", () => {
    expect(planTodoHoldWake(waitItem, undefined, null, heldAtMs)).toBeNull();
    expect(planTodoHoldWake(waitItem, undefined, resolved, heldAtMs)).toMatchObject({
      kind: "wake",
      attempts: 0,
    });
  });

  it("never plans a delivered wake again", () => {
    const entry: TodoHoldWakeState = {
      itemId: "i1",
      wake: { holdEventId: "hold-1", attempts: 0, at: HELD_AT, delivered: true },
    };
    expect(
      planTodoHoldWake(waitItem, entry, resolved, heldAtMs + 10 * TODO_WAIT_RETRY_MS),
    ).toBeNull();
  });

  it("spaces retries and stops at 3 attempts", () => {
    const entry = (attempts: number): TodoHoldWakeState => ({
      itemId: "i1",
      wake: { holdEventId: "hold-1", attempts, at: HELD_AT },
    });
    expect(
      planTodoHoldWake(waitItem, entry(1), resolved, heldAtMs + TODO_WAIT_RETRY_MS - 1),
    ).toBeNull();
    expect(
      planTodoHoldWake(waitItem, entry(1), resolved, heldAtMs + TODO_WAIT_RETRY_MS),
    ).toMatchObject({
      attempts: 1,
    });
    expect(
      planTodoHoldWake(waitItem, entry(2), resolved, heldAtMs + TODO_WAIT_RETRY_MS),
    ).toMatchObject({
      attempts: 2,
    });
    expect(
      planTodoHoldWake(waitItem, entry(3), resolved, heldAtMs + 99 * TODO_WAIT_RETRY_MS),
    ).toBeNull();
  });

  it("a new hold event starts a fresh wake", () => {
    const entry: TodoHoldWakeState = {
      itemId: "i1",
      wake: { holdEventId: "old", attempts: 3, at: HELD_AT, delivered: true },
    };
    expect(planTodoHoldWake(waitItem, entry, resolved, heldAtMs)).toMatchObject({
      kind: "wake",
      attempts: 0,
    });
  });
});

describe("reminder schedule", () => {
  const free = item();
  it("fires at +4h then every 4h from the last reminder, max 3", () => {
    expect(
      planTodoHoldWake(free, undefined, null, heldAtMs + TODO_HOLD_REMINDER_INTERVAL_MS - 1),
    ).toBeNull();
    expect(
      planTodoHoldWake(free, undefined, null, heldAtMs + TODO_HOLD_REMINDER_INTERVAL_MS),
    ).toMatchObject({
      kind: "reminder",
      count: 0,
    });
    const at = new Date(heldAtMs + TODO_HOLD_REMINDER_INTERVAL_MS).toISOString();
    const entry: TodoHoldWakeState = { itemId: "i1", reminders: { count: 1, at } };
    expect(
      planTodoHoldWake(free, entry, null, heldAtMs + 2 * TODO_HOLD_REMINDER_INTERVAL_MS - 1),
    ).toBeNull();
    expect(
      planTodoHoldWake(free, entry, null, heldAtMs + 2 * TODO_HOLD_REMINDER_INTERVAL_MS),
    ).toMatchObject({
      count: 1,
    });
    const last: TodoHoldWakeState = { itemId: "i1", reminders: { count: 3, at } };
    expect(
      planTodoHoldWake(free, last, null, heldAtMs + 99 * TODO_HOLD_REMINDER_INTERVAL_MS),
    ).toBeNull();
  });
});

describe("re-hold keeps reminder budget", () => {
  it("counts a later hold of the same item against the used budget", () => {
    const usedAt = new Date(heldAtMs + 3 * TODO_HOLD_REMINDER_INTERVAL_MS).toISOString();
    const entry: TodoHoldWakeState = { itemId: "i1", reminders: { count: 3, at: usedAt } };
    const rehold = { ...item(undefined, usedAt), holdEventId: "hold-2" };
    expect(
      planTodoHoldWake(
        rehold,
        entry,
        null,
        Date.parse(usedAt) + 10 * TODO_HOLD_REMINDER_INTERVAL_MS,
      ),
    ).toBeNull();
    const partial: TodoHoldWakeState = { itemId: "i1", reminders: { count: 1, at: HELD_AT } };
    expect(
      planTodoHoldWake(
        rehold,
        partial,
        null,
        Date.parse(usedAt) + TODO_HOLD_REMINDER_INTERVAL_MS - 1,
      ),
    ).toBeNull();
    expect(
      planTodoHoldWake(rehold, partial, null, Date.parse(usedAt) + TODO_HOLD_REMINDER_INTERVAL_MS),
    ).toMatchObject({ kind: "reminder", count: 1 });
  });
});

describe("prunes completed and cancelled items", () => {
  it("keeps open and held entries, drops finished and unknown ones", () => {
    const entries: TodoHoldWakeState[] = ["open", "held", "completed", "cancelled", "gone"].map(
      (id) => ({ itemId: id, reminders: { count: 1, at: HELD_AT } }),
    );
    const pruned = pruneTodoHoldWakes(
      entries,
      projection([
        { id: "open", status: "open" },
        { id: "held", status: "held" },
        { id: "completed", status: "completed" },
        { id: "cancelled", status: "cancelled" },
      ]),
    );
    expect(pruned.map((entry) => entry.itemId)).toEqual(["open", "held"]);
  });
});

describe("message contains hold id", () => {
  it("names item, target, outcome and hold id in a wake", () => {
    const plan = planTodoHoldWake(waitItem, undefined, resolved, heldAtMs);
    if (!plan) throw new Error("no plan");
    const text = todoHoldWakeMessage(plan);
    expect(text).toContain("session t completed");
    expect(text).toContain('item i1 "Do it"');
    expect(text).toContain("resume i1");
    expect(text).toContain("Hold hold-1.");
  });

  it("names the count and wait flags in a reminder", () => {
    const text = todoHoldWakeMessage({ kind: "reminder", item: item(), count: 1 });
    expect(text).toContain("reminder 2/3");
    expect(text).toContain("--wait-pr <url> or --wait-session <id>");
    expect(text).toContain("Hold hold-1.");
  });
});
