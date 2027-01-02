import { z } from "zod";
import { TASK_ID_PATTERN } from "../task-id.js";
import {
  claimTaskIssue,
  readTaskIssueReceipt,
  type TaskIssueIntent,
  type TaskIssueReceipt,
  type LinearIssueScope,
} from "../task-issue-claims.js";
import {
  assertTaskProject,
  createTaskInTransaction,
  effectiveStatusSet,
  idSchema,
  logTaskCreated,
  parseBody,
  TASK_TITLE_MAX,
  TaskError,
  taskNotFoundError,
  taskView,
  transactTasks,
  type TaskView,
} from "../tasks.js";
import type { Task, TaskTransaction } from "../task-store.js";
import type { LinearBacklogConfig } from "../types.js";
import { bindLinearReader, parseLinearExternalId } from "./linear.js";
import type { Issue } from "./reader.js";

const PROVIDER = "linear";

const bindSchema = z.discriminatedUnion("action", [
  z
    .object({
      project: idSchema,
      externalId: z.string().min(1),
      action: z.literal("link"),
      taskId: z.string().regex(TASK_ID_PATTERN),
    })
    .strict(),
  z
    .object({ project: idSchema, externalId: z.string().min(1), action: z.literal("take") })
    .strict(),
]);

export interface LinearBacklogDeps {
  hasProject: (project: string) => boolean;
  getDataDir: () => string;
  getLinearBacklog: (project: string) => LinearBacklogConfig | undefined;
  transport: (url: string, init: RequestInit) => Promise<Response>;
}

export interface LinearBindingResult {
  binding: {
    provider: typeof PROVIDER;
    organizationId: string;
    issueId: string;
    project: string;
    taskId: string;
    action: "link" | "take";
  };
  task: TaskView;
  replayed: boolean;
}

type Bound = { status: "claimed" | "replayed"; receipt: TaskIssueReceipt; task: TaskView };

/** Manual Linear Backlog binding. Owns Linear semantics; claim rows live in task-issue-claims.ts. */
export class LinearBacklogService {
  constructor(private readonly deps: LinearBacklogDeps) {}

  async list(params: URLSearchParams): Promise<{ items: Issue[]; truncated: boolean }> {
    const project = params.get("project");
    if (!project) {
      throw new TaskError({
        code: "missing_project",
        error: "project query parameter is required",
      });
    }
    const config = this.config(project);
    const read = await this.read(config);
    return { items: [...read.items], truncated: read.truncated };
  }

  async bind(body: unknown): Promise<{ status: 200 | 201; body: LinearBindingResult }> {
    const request = parseBody(bindSchema, body, "invalid_task");
    const project = request.project;
    const config = this.config(project);
    const ids = parseLinearExternalId(request.externalId);
    if (!ids || ids.organizationId !== config.organizationId) throw notInBacklog();
    const { issueId } = ids;
    const scope: LinearIssueScope = {
      projectId: project,
      provider: PROVIDER,
      organizationId: config.organizationId,
      teamId: config.teamId,
      trackerProjectId: config.trackerProjectId,
      stateIds: config.stateIds,
    };
    const dataDir = this.deps.getDataDir();

    const stored = await transactTasks<{ receipt: TaskIssueReceipt; task: TaskView | null } | null>(
      dataDir,
      false,
      null,
      (tx) => {
        const receipt = readTaskIssueReceipt(tx, scope, issueId);
        return receipt ? { receipt, task: viewOf(tx, project, receipt.taskId) } : null;
      },
    );
    if (stored) {
      if (!matches(stored.receipt, request)) throw conflict();
      if (!stored.task) throw taskNotFoundError(project, stored.receipt.taskId);
      return { status: 200, body: result(scope, issueId, stored.receipt, stored.task, true) };
    }

    const item = (await this.read(config)).items.find(
      (entry) => entry.externalId === request.externalId,
    );
    if (!item) throw notInBacklog();

    const now = new Date().toISOString();
    const intent: TaskIssueIntent =
      request.action === "link"
        ? { action: "link", taskId: request.taskId }
        : {
            action: "take",
            createTask: (tx): Task =>
              createTaskInTransaction(
                tx,
                project,
                {
                  title: item.title.slice(0, TASK_TITLE_MAX).trimEnd(),
                  description: "",
                  priority: "normal",
                  source: { kind: "linear", externalId: item.externalId, url: item.url },
                  links: [{ kind: "ticket", url: item.url }],
                  assignedAgent: null,
                  dependsOn: [],
                  paused: false,
                },
                "ordinary",
                now,
              ).task,
          };
    const bound = await transactTasks<Bound | "conflict" | "task_not_found">(
      dataDir,
      true,
      undefined,
      (tx) => {
        // The read above awaited; a config reload may have changed the scope it verified
        // or the store this transaction writes.
        const active = this.config(project);
        if (bindingKey(this.deps.getDataDir(), active) !== bindingKey(dataDir, config)) {
          throw conflict();
        }
        const claim = claimTaskIssue(tx, scope, issueId, intent);
        if (!("receipt" in claim)) return claim.status;
        const task = viewOf(tx, project, claim.receipt.taskId);
        if (!task) throw taskNotFoundError(project, claim.receipt.taskId);
        return { status: claim.status, receipt: claim.receipt, task };
      },
    );
    if (bound === "conflict") throw conflict();
    if (bound === "task_not_found") {
      if (request.action !== "link") throw new Error("Take created no task");
      throw taskNotFoundError(project, request.taskId);
    }
    if (bound.status === "claimed" && bound.receipt.action === "take") {
      logTaskCreated(dataDir, project, bound.task);
    }
    return {
      status: bound.status === "claimed" ? 201 : 200,
      body: result(scope, issueId, bound.receipt, bound.task, bound.status === "replayed"),
    };
  }

  private config(project: string): LinearBacklogConfig {
    assertTaskProject(this.deps, project);
    const config = this.deps.getLinearBacklog(project);
    if (!config) {
      throw new TaskError({
        code: "linear_not_configured",
        error: `Project "${project}" has no linearBacklog configured`,
      });
    }
    return config;
  }

  private async read(config: LinearBacklogConfig) {
    const read = await bindLinearReader(config, config.token, this.deps.transport).read(
      new AbortController().signal,
    );
    if (!read.ok) {
      throw new TaskError({
        code: "linear_unavailable",
        reason: read.failure.reason,
        error: `Linear Backlog is unavailable: ${read.failure.reason}`,
      });
    }
    return read;
  }
}

function bindingKey(dataDir: string, config: LinearBacklogConfig): string {
  return JSON.stringify([
    dataDir,
    config.organizationId,
    config.teamId,
    config.trackerProjectId,
    [...config.stateIds].sort(),
  ]);
}

function matches(receipt: TaskIssueReceipt, request: z.output<typeof bindSchema>): boolean {
  return (
    receipt.action === request.action &&
    (request.action === "take" || receipt.taskId === request.taskId)
  );
}

function viewOf(tx: TaskTransaction, project: string, taskId: string): TaskView | null {
  const task = tx.get(project, taskId);
  return task ? taskView(task, effectiveStatusSet(tx, project)) : null;
}

function result(
  scope: LinearIssueScope,
  issueId: string,
  receipt: TaskIssueReceipt,
  task: TaskView,
  replayed: boolean,
): LinearBindingResult {
  return {
    binding: {
      provider: PROVIDER,
      organizationId: scope.organizationId,
      issueId,
      project: scope.projectId,
      taskId: receipt.taskId,
      action: receipt.action,
    },
    task,
    replayed,
  };
}

function notInBacklog(): TaskError {
  return new TaskError({
    code: "issue_not_in_backlog",
    error: "Issue is not in the configured Linear Backlog",
  });
}

function conflict(): TaskError {
  return new TaskError({
    code: "binding_conflict",
    error: "Linear issue is already bound",
  });
}
