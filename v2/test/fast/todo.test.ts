import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSession, writeSession } from "../../src/metadata.js";
import { taskTodoPath } from "../../src/task-data.js";
import {
  closeTodoItems,
  ensureTodoLedger,
  inheritTodo,
  mutateTodo,
  planHandoffReconcile,
  planHandoffTodo,
  readTaskLedgerSources,
  readTodoIfPresent,
  replayTodo,
  TodoLedgerCorruptError,
  InvalidTodoRequestError,
  TodoTransitionConflictError,
} from "../../src/todo.js";
import type { SessionRecord, TodoActor, TodoProjection } from "../../src/types.js";
import { createTempDir } from "../helpers/common.js";

const tempDirs: string[] = [];
const actor: TodoActor = { kind: "agent", agent: "codex", sessionId: "s-1" };

function requiredSession(dataDir: string, sessionId: string): SessionRecord {
  const session = readSession(dataDir, sessionId);
  if (!session) throw new Error(`Missing test session ${sessionId}`);
  return session;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(status: SessionRecord["status"] = "running") {
  const dataDir = await createTempDir("spur-todo-");
  tempDirs.push(dataDir);
  const session: SessionRecord = {
    id: "s-1",
    project: "test",
    workspaceId: "s-1",
    agent: "codex",
    prompt: "Implement native ToDo",
    branch: "feature/todo",
    worktree: true,
    worktreePath: "/tmp/todo",
    tmuxSession: "todo",
    launchCommand: "codex",
    status,
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
  };
  writeSession(dataDir, session);
  return { dataDir, session };
}

describe("Spur ToDo ledger", () => {
  it("validates shared lines but replays transitions only for the requested author", async () => {
    const { dataDir, session } = await fixture();
    const first = { ...session, taskId: "7", taskDataVersion: 1, todoLedgerVersion: 1 } as const;
    const second = { ...first, id: "s-2" };
    const secondActor = { ...actor, sessionId: second.id };
    expect(readTodoIfPresent(dataDir, first)).toBeNull();
    const mine = mutateTodo(dataDir, first, { action: "add", text: "First", reason: "r" }, actor);
    const theirs = mutateTodo(
      dataDir,
      second,
      { action: "add", text: "Second", reason: "r" },
      secondActor,
    );
    const [item] = mine.items;
    const [other] = theirs.items;
    if (!item || !other) throw new Error("missing items");
    expect(() =>
      mutateTodo(
        dataDir,
        second,
        { action: "complete", itemId: item.id, reason: "r" },
        secondActor,
      ),
    ).toThrow(TodoTransitionConflictError);
    const done = mutateTodo(
      dataDir,
      first,
      { action: "complete", itemId: item.id, reason: "r" },
      actor,
    );
    const path = taskTodoPath(dataDir, { project: first.project, taskId: first.taskId });
    const text = readFileSync(path, "utf8");
    expect(text.trim().split("\n")).toHaveLength(3);
    expect(
      readTaskLedgerSources(dataDir, { project: first.project, taskId: first.taskId }),
    ).toEqual([
      { sessionId: first.id, projection: done },
      { sessionId: second.id, projection: theirs },
    ]);
    writeFileSync(
      path,
      text +
        JSON.stringify({
          ...other.history[0],
          eventId: "invalid-event",
          type: "item_completed",
          itemId: item.id,
        }) +
        "\n",
    );
    expect(replayTodo(dataDir, first)).toEqual(done);
    expect(readTodoIfPresent(dataDir, first)).toEqual(done);
    expect(() => replayTodo(dataDir, second)).toThrow(/Task test\/7 ToDo ledger.*unknown item/);
    expect(() =>
      readTaskLedgerSources(dataDir, { project: first.project, taskId: first.taskId }),
    ).toThrow(/unknown item/);

    for (const invalid of ["{", "{}", JSON.stringify(other.history[0])]) {
      writeFileSync(path, text + invalid + "\n");
      expect(() => replayTodo(dataDir, first)).toThrow(TodoLedgerCorruptError);
      expect(() => readTodoIfPresent(dataDir, second)).toThrow(TodoLedgerCorruptError);
    }
  });

  it("hands legacy items off to the task without appending task events to the session ledger", async () => {
    const { dataDir, session } = await fixture();
    const successor = { ...session, id: "s-2", taskId: "7", taskDataVersion: 1 } as const;
    mutateTodo(dataDir, session, { action: "add", text: "Legacy", reason: "r" }, actor);
    const plan = planHandoffTodo(replayTodo(dataDir, session), session.id);
    inheritTodo(dataDir, successor, plan);
    const [item] = replayTodo(dataDir, successor).items;
    if (!item?.handoffFrom) throw new Error("missing inherited item");
    closeTodoItems(
      dataDir,
      session,
      [
        {
          itemId: item.handoffFrom.itemId,
          handoffTo: { sessionId: successor.id, itemId: item.id },
        },
      ],
      "handed off",
    );
    expect(replayTodo(dataDir, successor).counts.open).toBe(1);
    expect(
      readFileSync(join(dataDir, "sessions", "s-1", "todo.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { sessionId: string }).sessionId),
    ).toEqual(["s-1", "s-1"]);
  });
  it.each(["cli", "ui", "mcp", "telegram"] as const)("persists human %s actor", async (origin) => {
    const { dataDir, session } = await fixture();
    const human: TodoActor = { kind: "human", origin };
    mutateTodo(dataDir, session, { action: "add", text: "Task", reason: "Human request" }, human);
    expect(replayTodo(dataDir, session).items).toHaveLength(1);
    expect(readFileSync(join(dataDir, "sessions", session.id, "todo.jsonl"), "utf8")).toContain(
      JSON.stringify(human),
    );
  });

  it("rejects an invalid human origin during disk replay", async () => {
    const { dataDir, session } = await fixture();
    mutateTodo(dataDir, session, { action: "add", text: "Task", reason: "Request" }, actor);
    const path = join(dataDir, "sessions", session.id, "todo.jsonl");
    const events = replayTodo(dataDir, session);
    expect(events.items).toHaveLength(1);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        JSON.stringify(actor),
        JSON.stringify({ kind: "human", origin: "bot" }),
      ),
    );
    expect(() => replayTodo(dataDir, session)).toThrow(TodoLedgerCorruptError);
  });
  it("starts empty and writes no ledger file until the first real item", async () => {
    const { dataDir, session } = await fixture();
    const first = ensureTodoLedger(dataDir, session);
    const marked = readSession(dataDir, session.id);
    if (!marked) throw new Error("Expected marked session");
    const ledgerFile = join(dataDir, "sessions", session.id, "todo.jsonl");

    expect(first.counts.total).toBe(0);
    expect(first.items).toHaveLength(0);
    expect(marked?.todoLedgerVersion).toBe(1);
    expect(existsSync(ledgerFile)).toBe(false);

    const second = ensureTodoLedger(dataDir, marked);
    expect(second.counts.total).toBe(0);
    expect(existsSync(ledgerFile)).toBe(false);

    const added = mutateTodo(
      dataDir,
      requiredSession(dataDir, session.id),
      { action: "add", text: "Implement native ToDo", reason: "Session objective" },
      actor,
    );
    expect(added.counts.total).toBe(1);
    expect(existsSync(ledgerFile)).toBe(true);
  });

  it("preserves history through every supported transition", async () => {
    const { dataDir, session } = await fixture();
    let projection = mutateTodo(
      dataDir,
      session,
      { action: "add", text: "Implement native ToDo", reason: "Session objective" },
      actor,
    );
    const initial = projection.items[0]?.id;
    if (!initial) throw new Error("Expected initial item");
    projection = mutateTodo(
      dataDir,
      requiredSession(dataDir, session.id),
      {
        action: "hold",
        itemId: initial,
        reason: "Need answer",
        blocker: "human",
        requiredHumanAction: "Choose API name",
      },
      actor,
    );
    expect(projection.status).toBe("held");
    mutateTodo(
      dataDir,
      requiredSession(dataDir, session.id),
      { action: "resume", itemId: initial },
      actor,
    );
    mutateTodo(
      dataDir,
      requiredSession(dataDir, session.id),
      { action: "complete", itemId: initial, reason: "Shipped" },
      actor,
    );
    projection = mutateTodo(
      dataDir,
      requiredSession(dataDir, session.id),
      { action: "add", text: "Document it", reason: "Public command" },
      actor,
    );
    const added = projection.items[1]?.id;
    if (!added) throw new Error("Expected added item");
    projection = mutateTodo(
      dataDir,
      requiredSession(dataDir, session.id),
      { action: "cancel", itemId: added, reason: "Covered elsewhere" },
      actor,
    );

    expect(projection.status).toBe("resolved");
    expect(projection.items[0]?.history).toHaveLength(4);
    expect(projection.items[1]?.history).toHaveLength(2);
    expect(() =>
      mutateTodo(
        dataDir,
        requiredSession(dataDir, session.id),
        { action: "resume", itemId: initial },
        actor,
      ),
    ).toThrow(TodoTransitionConflictError);
  });

  it("fails closed for a torn or malformed ledger", async () => {
    const { dataDir, session } = await fixture();
    mutateTodo(
      dataDir,
      session,
      { action: "add", text: "Implement native ToDo", reason: "Session objective" },
      actor,
    );
    const path = join(dataDir, "sessions", session.id, "todo.jsonl");
    writeFileSync(path, `${readFileSync(path, "utf8")}{`, "utf8");
    expect(() => replayTodo(dataDir, session)).toThrow(TodoLedgerCorruptError);
  });

  it("rejects a ledger file missing its trailing newline", async () => {
    const { dataDir, session } = await fixture();
    mutateTodo(
      dataDir,
      session,
      { action: "add", text: "Implement native ToDo", reason: "Session objective" },
      actor,
    );
    const path = join(dataDir, "sessions", session.id, "todo.jsonl");
    const content = readFileSync(path, "utf8");
    writeFileSync(path, content.slice(0, -1), "utf8");
    expect(() => replayTodo(dataDir, session)).toThrow(/empty or truncated/);
  });

  it("throws TodoLedgerCorruptError, not a raw fs error, when the ledger file is absent", async () => {
    const { dataDir, session } = await fixture();
    expect(() => replayTodo(dataDir, session)).toThrow(TodoLedgerCorruptError);
  });

  it("classifies missing and truncated replay throws as transient for nudge give-up", async () => {
    const { dataDir, session } = await fixture();
    try {
      replayTodo(dataDir, session);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TodoLedgerCorruptError);
      expect((error as TodoLedgerCorruptError).transient).toBe(true);
    }

    mutateTodo(
      dataDir,
      session,
      { action: "add", text: "Implement native ToDo", reason: "Session objective" },
      actor,
    );
    const path = join(dataDir, "sessions", session.id, "todo.jsonl");
    const content = readFileSync(path, "utf8");
    writeFileSync(path, content.slice(0, -1), "utf8");
    try {
      replayTodo(dataDir, session);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TodoLedgerCorruptError);
      expect((error as TodoLedgerCorruptError).transient).toBe(true);
    }
  });

  it("classifies deterministic replay errors as non-transient for nudge give-up", () => {
    expect(
      new TodoLedgerCorruptError("s-1", "Event contains an invalid transition").transient,
    ).toBe(false);
    expect(new TodoLedgerCorruptError("s-1", "Duplicate item id").transient).toBe(false);
    expect(new TodoLedgerCorruptError("s-1", "Event references an unknown item").transient).toBe(
      false,
    );
  });

  it("rejects blank mutation fields before append", async () => {
    const { dataDir, session } = await fixture();
    mutateTodo(
      dataDir,
      session,
      { action: "add", text: "Implement native ToDo", reason: "Session objective" },
      actor,
    );
    expect(() =>
      mutateTodo(
        dataDir,
        requiredSession(dataDir, session.id),
        { action: "add", text: " ", reason: "scope" },
        actor,
      ),
    ).toThrow(InvalidTodoRequestError);
  });

  it("replays a legacy human override on an empty ledger without throwing", async () => {
    const { dataDir, session } = await fixture();
    ensureTodoLedger(dataDir, session);
    const sessionDir = join(dataDir, "sessions", session.id);
    mkdirSync(sessionDir, { recursive: true });
    const path = join(sessionDir, "todo.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({
        version: 1,
        eventId: "override-1",
        sessionId: session.id,
        at: "2026-08-20T00:01:00.000Z",
        actor: { kind: "human", origin: "cli" },
        type: "finish_override_recorded",
        reason: "Nothing to track",
        unfinishedItemIds: [],
      })}\n`,
      "utf8",
    );
    const after = replayTodo(dataDir, session);
    expect(after.counts.total).toBe(0);
    expect(after.finishOverrides).toHaveLength(1);
  });

  it("terminal sessions with no ledger file start empty rather than seeded", async () => {
    const { dataDir, session } = await fixture("completed");
    const projection = ensureTodoLedger(dataDir, session);
    expect(projection.status).toBe("resolved");
    expect(projection.counts.total).toBe(0);
    expect(readSession(dataDir, session.id)?.todoLedgerVersion).toBe(1);
  });

  it("repairs a terminal migration interrupted after the initial add", async () => {
    const { dataDir, session } = await fixture("completed");
    const ledgerDir = join(dataDir, "sessions", session.id);
    mkdirSync(ledgerDir, { recursive: true });
    writeFileSync(
      join(ledgerDir, "todo.jsonl"),
      `${JSON.stringify({
        version: 1,
        eventId: "interrupted-add",
        sessionId: session.id,
        at: "2026-08-20T00:01:00.000Z",
        actor: { kind: "system", source: "legacy_migration" },
        type: "item_added",
        itemId: "legacy-item",
        text: session.prompt,
        reason: "Imported from the session objective when Spur ToDo was enabled",
      })}\n`,
      "utf8",
    );

    const projection = ensureTodoLedger(dataDir, session);

    expect(projection.items[0]?.status).toBe("completed");
    expect(readSession(dataDir, session.id)?.todoLedgerVersion).toBe(1);
    expect(readFileSync(join(ledgerDir, "todo.jsonl"), "utf8").split("\n")).toHaveLength(3);
  });

  it("replays unchanged history after the session shard is archived", async () => {
    const { dataDir, session } = await fixture();
    const before = mutateTodo(
      dataDir,
      session,
      { action: "add", text: "Implement native ToDo", reason: "Session objective" },
      actor,
    );
    const archivedParent = join(dataDir, "sessions-archive", session.project);
    mkdirSync(archivedParent, { recursive: true });
    renameSync(join(dataDir, "sessions", session.id), join(archivedParent, session.id));
    expect(replayTodo(dataDir, session)).toEqual(before);
  });

  it("replays handoffFrom and handoffTo and keeps hold blockers", async () => {
    const { dataDir, session } = await fixture();
    mutateTodo(dataDir, session, { action: "add", text: "Open", reason: "Why open" }, actor);
    const held = mutateTodo(
      dataDir,
      session,
      { action: "add", text: "Held", reason: "Why held" },
      actor,
    ).items[1];
    if (!held) throw new Error("missing item");
    mutateTodo(
      dataDir,
      session,
      {
        action: "hold",
        itemId: held.id,
        reason: "Waiting",
        blocker: "human",
        requiredHumanAction: "Approve",
      },
      actor,
    );
    const plan = planHandoffTodo(replayTodo(dataDir, session), session.id);
    expect(plan.map((item) => item.text)).toEqual(["Open", "Held"]);
    expect(plan[1]?.hold).toEqual({
      reason: "Waiting",
      blocker: { kind: "human", requiredAction: "Approve" },
    });
    const successor = { id: "s-2", project: session.project };
    inheritTodo(dataDir, successor, plan);
    const inherited = replayTodo(dataDir, { id: "s-2", project: "test" });
    expect(inherited.items.map((item) => [item.status, item.handoffFrom?.sessionId])).toEqual([
      ["open", "s-1"],
      ["held", "s-1"],
    ]);
    expect(inherited.items[0]?.added.reason).toBe("Why open");
    expect(inherited.items[1]?.latestTransition?.blocker).toEqual({
      kind: "human",
      requiredAction: "Approve",
    });
    expect(inherited.items[0]?.added.actor).toEqual({ kind: "system", source: "handoff" });
    const first = plan[0];
    if (!first) throw new Error("missing plan");
    closeTodoItems(
      dataDir,
      session,
      [{ itemId: first.from.itemId, handoffTo: { sessionId: "s-2", itemId: first.itemId } }],
      "handed off to s-2",
    );
    expect(replayTodo(dataDir, session).items[0]?.handoffTo).toEqual({
      sessionId: "s-2",
      itemId: first.itemId,
    });
  });

  it("rejects a blank handoffFrom or handoffTo as corrupt", async () => {
    const { dataDir, session } = await fixture();
    const path = join(dataDir, "sessions", session.id, "todo.jsonl");
    mkdirSync(join(dataDir, "sessions", session.id), { recursive: true });
    const base = { version: 1, sessionId: session.id, at: "2026-08-20T00:00:00.000Z", actor };
    writeFileSync(
      path,
      `${JSON.stringify({
        ...base,
        eventId: "e1",
        type: "item_added",
        itemId: "i1",
        text: "T",
        reason: "R",
        handoffFrom: { sessionId: " ", itemId: "x" },
      })}\n`,
    );
    expect(() => replayTodo(dataDir, session)).toThrow(TodoLedgerCorruptError);
    writeFileSync(
      path,
      `${JSON.stringify({ ...base, eventId: "e1", type: "item_added", itemId: "i1", text: "T", reason: "R" })}\n${JSON.stringify(
        {
          ...base,
          eventId: "e2",
          type: "item_cancelled",
          itemId: "i1",
          reason: "R",
          handoffTo: { sessionId: "s-2", itemId: "" },
        },
      )}\n`,
    );
    expect(() => replayTodo(dataDir, session)).toThrow(TodoLedgerCorruptError);
  });

  it("hold with waitFor round-trips", async () => {
    const { dataDir, session } = await fixture();
    const added = mutateTodo(dataDir, session, { action: "add", text: "T", reason: "r" }, actor);
    const item = added.items[0];
    if (!item) throw new Error("missing item");
    const waitFor = [
      { kind: "pr", url: "https://github.com/o/r/pull/5" },
      { kind: "session", sessionId: "s-9" },
    ] as const;
    const held = mutateTodo(
      dataDir,
      session,
      { action: "hold", itemId: item.id, reason: "w", blocker: "external", waitFor: [...waitFor] },
      actor,
    );
    expect(held.items[0]?.latestTransition?.blocker).toEqual({
      kind: "external",
      waitFor: [...waitFor],
    });
    expect(replayTodo(dataDir, session).items[0]?.latestTransition?.blocker).toEqual({
      kind: "external",
      waitFor: [...waitFor],
    });
  });

  it("rejects malformed waitFor in ledger", async () => {
    const bad: unknown[] = [
      [],
      [{ kind: "pr", url: " " }],
      [{ kind: "session", sessionId: "a", extra: 1 }],
      [
        { kind: "session", sessionId: "a" },
        { kind: "session", sessionId: "b" },
      ],
      [{ kind: "x" }],
    ];
    for (const waitFor of bad) {
      const { dataDir, session } = await fixture();
      const path = join(dataDir, "sessions", session.id, "todo.jsonl");
      mkdirSync(join(dataDir, "sessions", session.id), { recursive: true });
      const base = { version: 1, sessionId: session.id, at: "2026-08-20T00:00:00.000Z", actor };
      writeFileSync(
        path,
        `${JSON.stringify({ ...base, eventId: "e1", type: "item_added", itemId: "i1", text: "T", reason: "R" })}\n${JSON.stringify(
          {
            ...base,
            eventId: "e2",
            type: "item_held",
            itemId: "i1",
            reason: "R",
            blocker: { kind: "external", waitFor },
          },
        )}\n`,
      );
      expect(() => replayTodo(dataDir, session)).toThrow(TodoLedgerCorruptError);
    }
    const { dataDir, session } = await fixture();
    mkdirSync(join(dataDir, "sessions", session.id), { recursive: true });
    const base = { version: 1, sessionId: session.id, at: "2026-08-20T00:00:00.000Z", actor };
    writeFileSync(
      join(dataDir, "sessions", session.id, "todo.jsonl"),
      `${JSON.stringify({ ...base, eventId: "e1", type: "item_added", itemId: "i1", text: "T", reason: "R" })}\n${JSON.stringify(
        {
          ...base,
          eventId: "e2",
          type: "item_held",
          itemId: "i1",
          reason: "R",
          blocker: {
            kind: "human",
            requiredAction: "A",
            waitFor: [{ kind: "session", sessionId: "a" }],
          },
        },
      )}\n`,
    );
    expect(() => replayTodo(dataDir, session)).toThrow(TodoLedgerCorruptError);
  });

  it("handoff carries waitFor to the successor hold", async () => {
    const { dataDir, session } = await fixture();
    const item = mutateTodo(dataDir, session, { action: "add", text: "T", reason: "r" }, actor)
      .items[0];
    if (!item) throw new Error("missing item");
    const waitFor = [{ kind: "session", sessionId: "s-9" } as const];
    mutateTodo(
      dataDir,
      session,
      { action: "hold", itemId: item.id, reason: "w", blocker: "external", waitFor },
      actor,
    );
    const plan = planHandoffTodo(replayTodo(dataDir, session), session.id);
    inheritTodo(dataDir, { id: "s-2", project: session.project }, plan);
    const inherited = replayTodo(dataDir, { id: "s-2", project: session.project });
    expect(inherited.items[0]?.latestTransition?.blocker).toEqual({ kind: "external", waitFor });
  });

  it("closeTodoItems skips terminal items and returns closed ids", async () => {
    const { dataDir, session } = await fixture();
    mutateTodo(dataDir, session, { action: "add", text: "A", reason: "r" }, actor);
    const [item] = mutateTodo(
      dataDir,
      session,
      { action: "add", text: "B", reason: "r" },
      actor,
    ).items;
    if (!item) throw new Error("missing item");
    mutateTodo(dataDir, session, { action: "complete", itemId: item.id, reason: "done" }, actor);
    const ids = replayTodo(dataDir, session).items.map((entry) => entry.id);
    expect(
      closeTodoItems(
        dataDir,
        session,
        ids.map((itemId) => ({ itemId })),
        "failed",
      ),
    ).toEqual([ids[1]]);
    expect(closeTodoItems(dataDir, session, [{ itemId: ids[1] ?? "" }], "again")).toEqual([]);
    expect(replayTodo(dataDir, session).counts).toMatchObject({ completed: 1, cancelled: 1 });
  });

  it("planHandoffReconcile matches live copies and ignores rolled-back ones", async () => {
    const { dataDir, session } = await fixture();
    for (const text of ["A", "B", "C"]) {
      mutateTodo(dataDir, session, { action: "add", text, reason: "r" }, actor);
    }
    const source = replayTodo(dataDir, session);
    const plan = planHandoffTodo(source, session.id);
    inheritTodo(dataDir, { id: "s-2", project: session.project }, plan);
    // B's copy is rolled back; C's copy was cancelled by the successor agent.
    closeTodoItems(
      dataDir,
      { id: "s-2", project: session.project },
      [{ itemId: plan[1]?.itemId ?? "" }],
      "rollback",
    );
    mutateTodo(
      dataDir,
      { ...session, id: "s-2" },
      { action: "cancel", itemId: plan[2]?.itemId ?? "", reason: "not needed" },
      { kind: "agent", agent: "codex", sessionId: "s-2" },
    );

    const planned = planHandoffReconcile(source, session.id, [
      {
        sessionId: "s-2",
        projection: replayTodo(dataDir, { id: "s-2", project: "test" }),
        live: true,
      },
    ]);

    expect(planned.map((entry) => entry.itemId)).toEqual([
      plan[0]?.from.itemId,
      plan[2]?.from.itemId,
    ]);
    expect(planned[0]?.handoffTo).toEqual({ sessionId: "s-2", itemId: plan[0]?.itemId });
  });

  it("planHandoffReconcile: a legacy-migration close does not prove ownership", async () => {
    const { dataDir, session } = await fixture();
    mutateTodo(dataDir, session, { action: "add", text: "A", reason: "r" }, actor);
    const source = replayTodo(dataDir, session);
    inheritTodo(
      dataDir,
      { id: "s-2", project: session.project },
      planHandoffTodo(source, session.id),
    );
    // A killed successor without a ledger version gets its open copies closed by the migration.
    ensureTodoLedger(dataDir, { ...session, id: "s-2", workspaceId: "s-2", status: "killed" });
    const migrated = replayTodo(dataDir, { id: "s-2", project: "test" });
    expect(migrated.items[0]?.latestTransition?.actor).toEqual({
      kind: "system",
      source: "legacy_migration",
    });

    expect(
      planHandoffReconcile(source, session.id, [
        { sessionId: "s-2", projection: migrated, live: false },
      ]),
    ).toEqual([]);
  });

  it("planHandoffReconcile: a dead successor owns moved-on copies, never open ones", async () => {
    const { dataDir, session } = await fixture();
    for (const text of ["A", "B"]) {
      mutateTodo(dataDir, session, { action: "add", text, reason: "r" }, actor);
    }
    const source = replayTodo(dataDir, session);
    const plan = planHandoffTodo(source, session.id);
    const successor = { id: "s-2", project: session.project };
    inheritTodo(dataDir, successor, plan);
    // A's copy moved on to a later successor; B's copy is still open on the dead session.
    closeTodoItems(
      dataDir,
      successor,
      [{ itemId: plan[0]?.itemId ?? "", handoffTo: { sessionId: "s-3", itemId: "c-1" } }],
      "handed off to s-3",
    );

    const planned = planHandoffReconcile(source, session.id, [
      {
        sessionId: "s-2",
        projection: replayTodo(dataDir, { id: "s-2", project: "test" }),
        live: false,
      },
    ]);

    expect(planned.map((entry) => entry.itemId)).toEqual([plan[0]?.from.itemId]);
    expect(planned[0]?.handoffTo).toEqual({ sessionId: "s-2", itemId: plan[0]?.itemId });
  });

  it.each([
    ["live B holds an open copy", { bLive: true, withC: false }, "s-2"],
    ["dead B holds an open copy, nothing downstream", { bLive: false, withC: false }, undefined],
    ["dead B open copy, live C downstream open", { bLive: false, withC: true, cLive: true }, "s-2"],
    [
      "dead B open copy, dead C downstream open",
      { bLive: false, withC: true, cLive: false },
      undefined,
    ],
    [
      "dead B open copy, C copy rolled back",
      { bLive: false, withC: true, cLive: true, cRolledBack: true },
      undefined,
    ],
    [
      "B copy rolled back, live C downstream open",
      { bLive: true, withC: true, cLive: true, bVoided: "rollback" },
      "s-2",
    ],
    [
      "B copy migration-closed, live C downstream open",
      { bLive: false, withC: true, cLive: true, bVoided: "migration" },
      "s-2",
    ],
    [
      "B copy rolled back, nothing downstream live",
      { bLive: true, withC: true, cLive: false, bVoided: "rollback" },
      undefined,
    ],
    [
      "dead B copy moved on to a dead C",
      { bLive: false, withC: true, cLive: false, bMovedOn: true },
      "s-2",
    ],
  ] as Array<
    [
      string,
      {
        bLive: boolean;
        withC: boolean;
        cLive?: boolean;
        cRolledBack?: boolean;
        bMovedOn?: boolean;
        bVoided?: "rollback" | "migration";
      },
      string | undefined,
    ]
  >)("planHandoffReconcile chain: %s", async (_name, shape, expected) => {
    const { dataDir, session } = await fixture();
    mutateTodo(dataDir, session, { action: "add", text: "A", reason: "r" }, actor);
    const source = replayTodo(dataDir, session);
    const b = { id: "s-2", project: session.project };
    const c = { id: "s-3", project: session.project };
    inheritTodo(dataDir, b, planHandoffTodo(source, session.id));
    const ledgers: Array<{ sessionId: string; projection: TodoProjection; live: boolean }> = [];
    if (shape.withC) {
      const toC = planHandoffTodo(replayTodo(dataDir, { id: "s-2", project: "test" }), "s-2");
      inheritTodo(dataDir, c, toC);
      if (shape.cRolledBack) {
        closeTodoItems(
          dataDir,
          c,
          toC.map((item) => ({ itemId: item.itemId })),
          "rollback",
        );
      }
      if (shape.bVoided === "rollback") {
        closeTodoItems(
          dataDir,
          b,
          toC.map((item) => ({ itemId: item.from.itemId })),
          "rollback",
        );
      }
      if (shape.bVoided === "migration") {
        ensureTodoLedger(dataDir, { ...session, id: "s-2", workspaceId: "s-2", status: "killed" });
      }
      if (shape.bMovedOn) {
        closeTodoItems(
          dataDir,
          b,
          toC.map((item) => ({
            itemId: item.from.itemId,
            handoffTo: { sessionId: "s-3", itemId: item.itemId },
          })),
          "handed off to s-3",
        );
      }
      ledgers.push({
        sessionId: "s-3",
        projection: replayTodo(dataDir, { id: "s-3", project: "test" }),
        live: shape.cLive === true,
      });
    }
    ledgers.unshift({
      sessionId: "s-2",
      projection: replayTodo(dataDir, { id: "s-2", project: "test" }),
      live: shape.bLive,
    });

    const planned = planHandoffReconcile(source, session.id, ledgers);

    expect(planned.map((entry) => entry.successorId)).toEqual(expected ? [expected] : []);
  });
});
