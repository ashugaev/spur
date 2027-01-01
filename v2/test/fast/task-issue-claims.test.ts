import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  claimTaskIssue,
  migrateTaskIssueClaims,
  readTaskIssueReceipt,
  type TaskIssueScope,
} from "../../src/task-issue-claims.js";
import {
  TaskStore,
  TaskStoreBusyError,
  type Task,
  type TaskTransaction,
} from "../../src/task-store.js";
import { createTempDir } from "../helpers/common.js";

const scope: TaskIssueScope = {
  projectId: "sp",
  provider: "linear",
  organizationId: "org",
  teamId: "team",
  trackerProjectId: "tracker-project",
  stateIds: ["backlog", "triage"],
};
const issueId = "issue-1";
const now = "2026-12-25T00:00:00.000Z";
const url = "https://linear.app/example/issue/SP-1";

function withStore<T>(directory: string, run: (store: TaskStore) => T): T {
  const store = new TaskStore(directory);
  try {
    return run(store);
  } finally {
    store.close();
  }
}

function createTask(tx: TaskTransaction, projectId = scope.projectId): Task {
  return tx.create(
    projectId,
    {
      title: "Issue fixture",
      description: "",
      status: "backlog",
      priority: "normal",
      source: { kind: "linear", externalId: issueId, url },
      links: [{ kind: "ticket", url }],
      assignedAgent: null,
      dependsOn: [],
      paused: false,
    },
    now,
  );
}

it("leaves the claim schema absent on receipt reads and rejects unknown claim versions", async () => {
  const directory = await createTempDir("spur-task-issue-claims-");
  withStore(directory, (store) => {
    store.transaction((tx) => {
      expect(readTaskIssueReceipt(tx, scope, issueId)).toBeNull();
      expect(
        tx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'task_issue_claim_schema'").get(),
      ).toBeUndefined();
      migrateTaskIssueClaims(tx);
      migrateTaskIssueClaims(tx);
      expect(tx.db.prepare("PRAGMA user_version").get()?.user_version).toBe(8);
      tx.db.prepare("UPDATE task_issue_claim_schema SET version = 2").run();
    });
    expect(() => store.transaction(migrateTaskIssueClaims)).toThrow(
      "Unsupported task issue claim schema version",
    );
    expect(() => store.transaction((tx) => readTaskIssueReceipt(tx, scope, issueId))).toThrow(
      "Unsupported task issue claim schema version",
    );
  });
});

it("replays only the same project, scope and action target", async () => {
  const directory = await createTempDir("spur-task-issue-claims-");
  withStore(directory, (store) => {
    const [first, second, foreign] = store.transaction((tx) => [
      createTask(tx),
      createTask(tx),
      createTask(tx, "other"),
    ]);
    const link = { action: "link", taskId: first.id } as const;
    const receipt = { ...link };
    expect(
      store.transaction((tx) =>
        claimTaskIssue(tx, scope, "missing", {
          action: "link",
          taskId: "999",
        }),
      ),
    ).toEqual({ status: "task_not_found" });
    expect(store.transaction((tx) => claimTaskIssue(tx, scope, issueId, link))).toEqual({
      status: "claimed",
      receipt,
    });
    const reordered = { ...scope, stateIds: [...scope.stateIds].reverse() };
    expect(store.transaction((tx) => claimTaskIssue(tx, reordered, issueId, link))).toEqual({
      status: "replayed",
      receipt,
    });
    expect(store.transaction((tx) => readTaskIssueReceipt(tx, reordered, issueId))).toEqual(
      receipt,
    );

    const create = vi.fn(createTask);
    expect(
      store.transaction((tx) =>
        claimTaskIssue(tx, scope, issueId, { action: "take", createTask: create }),
      ),
    ).toEqual({ status: "conflict" });
    expect(create).not.toHaveBeenCalled();
    expect(
      store.transaction((tx) =>
        claimTaskIssue(tx, scope, issueId, { action: "link", taskId: second.id }),
      ),
    ).toEqual({ status: "conflict" });
    expect(foreign.id).toBe(first.id);
    for (const other of [
      { ...scope, projectId: foreign.projectId },
      { ...scope, teamId: "different-team" },
      { ...scope, trackerProjectId: "different-project" },
      { ...scope, stateIds: ["different-state"] },
    ]) {
      expect(store.transaction((tx) => readTaskIssueReceipt(tx, other, issueId))).toBeNull();
      expect(store.transaction((tx) => claimTaskIssue(tx, other, issueId, link))).toEqual({
        status: "conflict",
      });
    }
    expect(store.transaction((tx) => tx.get(scope.projectId, first.id))).toEqual(first);
  });
});

it("deduplicates by provider, organization and issue across competing connections", async () => {
  const directory = await createTempDir("spur-task-issue-claims-");
  withStore(directory, (first) => {
    withStore(directory, (second) => {
      const create = vi.fn(createTask);
      const take = { action: "take", createTask: create } as const;
      const result = first.transaction((tx) => {
        const claim = claimTaskIssue(tx, scope, issueId, take);
        expect(() =>
          second.transaction((other) => claimTaskIssue(other, scope, issueId, take)),
        ).toThrow(TaskStoreBusyError);
        return claim;
      });
      const receipt = { action: "take", taskId: "1" };
      expect(result).toEqual({ status: "claimed", receipt });
      expect(second.transaction((tx) => claimTaskIssue(tx, scope, issueId, take))).toEqual({
        status: "replayed",
        receipt,
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(
        second.transaction((tx) =>
          claimTaskIssue(tx, scope, issueId, {
            action: "link",
            taskId: "1",
          }),
        ),
      ).toEqual({ status: "conflict" });

      for (const [other, id] of [
        [{ ...scope, organizationId: "another-org" }, issueId],
        [{ ...scope, provider: "jira" }, issueId],
        [scope, "issue-2"],
      ] as const) {
        expect(second.transaction((tx) => claimTaskIssue(tx, other, id, take))).toMatchObject({
          status: "claimed",
        });
      }
      expect(create).toHaveBeenCalledTimes(4);
    });
  });
});

it("enforces the composite project/task foreign key", async () => {
  const directory = await createTempDir("spur-task-issue-claims-");
  withStore(directory, (store) => {
    const foreign = store.transaction((tx) => {
      migrateTaskIssueClaims(tx);
      return createTask(tx, "other");
    });
    expect(() =>
      store.transaction((tx) => {
        tx.db
          .prepare(
            `INSERT INTO task_issue_claims
               (provider, organization_id, issue_id, project_id, scope_stamp, action, task_id)
             VALUES ('linear', 'org', 'bad', 'sp', '', 'link', ?)`,
          )
          .run(foreign.id);
      }),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(store.transaction((tx) => tx.db.prepare("PRAGMA foreign_key_check").all())).toEqual([]);
    expect(store.transaction((tx) => readTaskIssueReceipt(tx, scope, "bad"))).toBeNull();
  });
});

it("rolls back an inserted Task and claim together and leaves no orphan on claim failure", async () => {
  const directory = await createTempDir("spur-task-issue-claims-");
  withStore(directory, (store) => {
    store.transaction(migrateTaskIssueClaims);
    const reader = new DatabaseSync(join(directory, "tasks.sqlite"), { readOnly: true });
    const count = (table: "tasks" | "task_issue_claims") =>
      reader.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;
    const take = { action: "take", createTask } as const;
    try {
      expect(() =>
        store.transaction((tx) => {
          expect(claimTaskIssue(tx, scope, issueId, take)).toMatchObject({ status: "claimed" });
          expect(count("tasks")).toBe(0);
          expect(count("task_issue_claims")).toBe(0);
          throw new Error("pre-commit fixture failure");
        }),
      ).toThrow("pre-commit fixture failure");
      expect(count("tasks")).toBe(0);
      expect(count("task_issue_claims")).toBe(0);
      store.transaction((tx) => {
        tx.db.exec(`
          CREATE TRIGGER reject_fixture_claim BEFORE INSERT ON task_issue_claims
          BEGIN SELECT RAISE(ABORT, 'fixture claim rejected'); END;
        `);
      });
      expect(() => store.transaction((tx) => claimTaskIssue(tx, scope, issueId, take))).toThrow(
        "fixture claim rejected",
      );
      expect(count("tasks")).toBe(0);
      expect(count("task_issue_claims")).toBe(0);
    } finally {
      reader.close();
    }
  });
});

it("reads a null receipt without creating the claim table, then the first claim commits", async () => {
  const directory = await createTempDir("spur-task-issue-claims-");
  withStore(directory, (store) => {
    store.transaction((tx) => createTask(tx));
  });
  withStore(directory, (store) => {
    const claimTables = () =>
      store.transaction((tx) =>
        tx.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'task_issue_claim%'").all(),
      );
    expect(store.transaction((tx) => readTaskIssueReceipt(tx, scope, issueId))).toBeNull();
    expect(claimTables()).toEqual([]);
    const link = { action: "link", taskId: "1" } as const;
    expect(store.transaction((tx) => claimTaskIssue(tx, scope, issueId, link))).toEqual({
      status: "claimed",
      receipt: link,
    });
    expect(claimTables().length).toBeGreaterThan(0);
  });
});

it("reopens with the plain TaskStore, keeps user_version and Task columns, and retains the receipt", async () => {
  const directory = await createTempDir("spur-task-issue-claims-");
  const originalColumns = withStore(directory, (store) =>
    store.transaction((tx) => tx.db.prepare("PRAGMA table_info(tasks)").all()),
  );
  const take = { action: "take", createTask } as const;
  const receipt = { action: "take", taskId: "1" };
  expect(
    withStore(directory, (store) =>
      store.transaction((tx) => claimTaskIssue(tx, scope, issueId, take)),
    ),
  ).toEqual({ status: "claimed", receipt });

  // Reopen through the plain TaskStore constructor and Task APIs alone.
  withStore(directory, (store) => {
    store.transaction((tx) => {
      expect(tx.db.prepare("PRAGMA user_version").get()?.user_version).toBe(8);
      expect(tx.db.prepare("PRAGMA table_info(tasks)").all()).toEqual(originalColumns);
      expect(tx.get(scope.projectId, receipt.taskId)).toMatchObject({
        source: { kind: "linear", externalId: issueId, url },
        links: [{ kind: "ticket", url }],
      });
      expect(createTask(tx).id).toBe("2");
    });
  });
  withStore(directory, (store) => {
    expect(store.transaction((tx) => readTaskIssueReceipt(tx, scope, issueId))).toEqual(receipt);
    expect(store.transaction((tx) => claimTaskIssue(tx, scope, issueId, take))).toEqual({
      status: "replayed",
      receipt,
    });
    expect(store.transaction((tx) => tx.list(scope.projectId, { limit: 10 }))).toHaveLength(2);
  });
});
