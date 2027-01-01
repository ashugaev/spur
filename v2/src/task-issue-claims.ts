import type { Task, TaskTransaction } from "./task-store.js";

/** The caller supplies the authorized project and verified provider scope. */
interface IssueScope {
  projectId: string;
  organizationId: string;
}

export interface LinearIssueScope extends IssueScope {
  provider: "linear";
  teamId: string;
  trackerProjectId: string;
  stateIds: readonly string[];
}

export interface JiraIssueScope extends IssueScope {
  provider: "jira";
}

export type TaskIssueScope = LinearIssueScope | JiraIssueScope;

export type TaskIssueIntent =
  | { action: "link"; taskId: string }
  | { action: "take"; createTask: (tx: TaskTransaction) => Task };

export interface TaskIssueReceipt {
  action: TaskIssueIntent["action"];
  taskId: string;
}

type ClaimResult =
  | { status: "claimed" | "replayed"; receipt: TaskIssueReceipt }
  | { status: "conflict" | "task_not_found" };

interface StoredClaim extends TaskIssueReceipt {
  projectId: string;
  scopeStamp: string;
}

// This migration belongs to claims. TaskStore continues to own PRAGMA user_version.
const SCHEMA_VERSION = 1;
const SCHEMA = `
CREATE TABLE task_issue_claim_schema (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL
);
CREATE TABLE task_issue_claims (
  provider TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  scope_stamp TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('link', 'take')),
  task_id TEXT NOT NULL,
  PRIMARY KEY (provider, organization_id, issue_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, id)
);
`;

function hasClaimSchema(tx: TaskTransaction): boolean {
  const exists = tx.db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'task_issue_claim_schema'",
    )
    .get();
  if (!exists) return false;
  const version = tx.db
    .prepare("SELECT version FROM task_issue_claim_schema WHERE singleton = 1")
    .get()?.version;
  if (version !== SCHEMA_VERSION) throw new Error("Unsupported task issue claim schema version");
  return true;
}

/** Install the additive claim schema in the caller's transaction. */
export function migrateTaskIssueClaims(tx: TaskTransaction): void {
  if (tx.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1) {
    throw new Error("Task issue claims require foreign key enforcement");
  }
  if (hasClaimSchema(tx)) return;
  tx.db.exec(SCHEMA);
  tx.db
    .prepare("INSERT INTO task_issue_claim_schema (singleton, version) VALUES (1, ?)")
    .run(SCHEMA_VERSION);
}

function scopeStamp(scope: TaskIssueScope): string {
  if (scope.provider === "jira") return "jira:site";
  return JSON.stringify([scope.teamId, scope.trackerProjectId, [...scope.stateIds].sort()]);
}

function readClaim(tx: TaskTransaction, scope: TaskIssueScope, issueId: string) {
  return tx.db
    .prepare(
      `SELECT project_id AS projectId, scope_stamp AS scopeStamp, action, task_id AS taskId
       FROM task_issue_claims WHERE provider = ? AND organization_id = ? AND issue_id = ?`,
    )
    .get(scope.provider, scope.organizationId, issueId) as StoredClaim | undefined;
}

function scopedReceipt(
  claim: StoredClaim | undefined,
  projectId: string,
  stamp: string,
): TaskIssueReceipt | null {
  if (!claim || claim.projectId !== projectId || claim.scopeStamp !== stamp) return null;
  return { action: claim.action, taskId: claim.taskId };
}

/** Reads never install the schema or disclose another scope's claim. */
export function readTaskIssueReceipt(
  tx: TaskTransaction,
  scope: TaskIssueScope,
  issueId: string,
): TaskIssueReceipt | null {
  if (!hasClaimSchema(tx)) return null;
  return scopedReceipt(readClaim(tx, scope, issueId), scope.projectId, scopeStamp(scope));
}

/** A successful claim is provisional until the caller's TaskStore.transaction commits. */
export function claimTaskIssue(
  tx: TaskTransaction,
  scope: TaskIssueScope,
  issueId: string,
  intent: TaskIssueIntent,
): ClaimResult {
  migrateTaskIssueClaims(tx);
  const stamp = scopeStamp(scope);
  const existing = readClaim(tx, scope, issueId);
  if (existing) {
    const receipt = scopedReceipt(existing, scope.projectId, stamp);
    if (
      receipt?.action === intent.action &&
      (intent.action === "take" || receipt.taskId === intent.taskId)
    ) {
      return { status: "replayed", receipt };
    }
    return { status: "conflict" };
  }

  const task =
    intent.action === "link" ? tx.get(scope.projectId, intent.taskId) : intent.createTask(tx);
  if (!task) return { status: "task_not_found" };
  if (task.projectId !== scope.projectId) {
    throw new Error("Task issue claim target belongs to another project");
  }

  tx.db
    .prepare(
      `INSERT INTO task_issue_claims
         (provider, organization_id, issue_id, project_id, scope_stamp, action, task_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      scope.provider,
      scope.organizationId,
      issueId,
      scope.projectId,
      stamp,
      intent.action,
      task.id,
    );
  return { status: "claimed", receipt: { action: intent.action, taskId: task.id } };
}
