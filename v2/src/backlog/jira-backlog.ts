import { z } from "zod";
import { PROJECT_ID_PATTERN } from "../config.js";
import { isJiraIssueId, jiraSiteIdentity, type JiraIssue } from "../jira.js";
import type { TaskAuthority } from "../task-authority.js";
import { TASK_ID_PATTERN } from "../task-id.js";
import { claimTaskIssue, type JiraIssueScope, type TaskIssueIntent } from "../task-issue-claims.js";
import type { TaskTransaction } from "../task-store.js";
import type { AppConfig, JiraSourceConfig } from "../types.js";
import {
  assertTaskProject,
  createTaskInTransaction,
  effectiveStatusSet,
  logTaskCreated,
  parseBody,
  runTaskTransaction,
  TASK_TITLE_MAX,
  TaskError,
  taskNotFoundError,
  taskView,
} from "../tasks.js";
import { bindBacklogReader } from "./providers.js";

const configuredId = z
  .string()
  .refine((value) => PROJECT_ID_PATTERN.test(value), "Expected a configured Jira identifier");
const bindFields = {
  project: configuredId,
  backlogId: configuredId,
  externalId: z.string().refine(isJiraIssueId, "Expected a Jira issue ID"),
};
const bindSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...bindFields,
      action: z.literal("link"),
      taskId: z.string().regex(TASK_ID_PATTERN),
    })
    .strict(),
  z.object({ ...bindFields, action: z.literal("take") }).strict(),
]);

function takeIssue(
  project: string,
  issue: Pick<JiraIssue, "title" | "url">,
  origin: "ordinary" | "configured-intake",
  now: string,
): TaskIssueIntent {
  return {
    action: "take",
    createTask: (tx) =>
      createTaskInTransaction(
        tx,
        project,
        {
          title: issue.title
            .slice(0, TASK_TITLE_MAX)
            .replace(/[\uD800-\uDBFF]$/u, "")
            .trimEnd(),
          description: "",
          priority: "normal",
          source: { kind: "manual" },
          links: [{ kind: "ticket", url: issue.url }],
          assignedAgent: null,
          dependsOn: [],
          paused: false,
        },
        origin,
        now,
      ).task,
  };
}

function bindingConflict(): TaskError {
  return new TaskError({
    code: "binding_conflict",
    error: "Jira issue binding conflicts with the request",
  });
}

interface JiraBacklogDeps {
  hasProject(project: string): boolean;
  getConfig(): AppConfig;
}

export class JiraBacklogService {
  constructor(
    private readonly deps: JiraBacklogDeps,
    private readonly authority: TaskAuthority,
  ) {}

  async bind(body: unknown, authorization?: string) {
    const request = parseBody(bindSchema, body, "invalid_task");
    const { project, backlogId, externalId: issueId } = request;
    assertTaskProject(this.deps, project);
    const config = this.deps.getConfig();
    const { dataDir } = config;
    const projectConfig = config.projects[project];
    const backlog =
      projectConfig && Object.hasOwn(projectConfig.backlog, backlogId)
        ? projectConfig.backlog[backlogId]
        : undefined;
    const source = backlog && projectConfig?.sources[backlog.source];
    const site = source?.type === "jira" ? jiraSiteIdentity(source.baseUrl) : null;
    const reader = backlog && site ? bindBacklogReader(backlog, source) : undefined;
    if (!site || !reader) {
      throw new TaskError({
        code: "jira_backlog_not_configured",
        error: "The requested Jira backlog is not configured for task binding",
      });
    }

    const storeModule = await import("../task-store.js");
    const assertActiveConfig = (): void => {
      const active = this.deps.getConfig();
      if (active.dataDir !== dataDir || active.projects[project] !== projectConfig) {
        throw bindingConflict();
      }
    };
    const assertAuthorized = (tx: TaskTransaction): void => {
      if (
        this.authority.protected(tx, project) &&
        this.authority.resolve(tx, project, undefined, authorization)?.kind !== "operator"
      ) {
        throw new TaskError({
          code: "task_forbidden",
          error: "Jira binding requires a verified project operator",
        });
      }
    };
    assertActiveConfig();
    if (storeModule.TaskStore.exists(dataDir)) {
      runTaskTransaction(storeModule, dataDir, assertAuthorized);
    }

    const { items } = await reader().catch(() => {
      throw new TaskError({ code: "jira_unavailable", error: "Jira Backlog is unavailable" });
    });
    const issue = items.find((item) => item.externalId === issueId && item.key.trim());
    if (!issue) {
      throw new TaskError({
        code: "issue_not_in_backlog",
        error: "Issue is not in the configured Jira Backlog",
      });
    }

    const scope: JiraIssueScope = { projectId: project, provider: "jira", organizationId: site };
    const intent =
      request.action === "link"
        ? request
        : takeIssue(project, issue, "ordinary", new Date().toISOString());
    assertActiveConfig();
    const bound = runTaskTransaction(storeModule, dataDir, (tx) => {
      assertActiveConfig();
      assertAuthorized(tx);
      const claim = claimTaskIssue(tx, scope, issueId, intent);
      if (claim.status === "conflict") throw bindingConflict();
      if (!("receipt" in claim)) {
        if (request.action !== "link") throw new Error("Jira Take created no task");
        throw taskNotFoundError(project, request.taskId);
      }
      const { receipt } = claim;
      const task = tx.get(project, receipt.taskId);
      if (!task) throw taskNotFoundError(project, receipt.taskId);
      return { ...claim, task: taskView(task, effectiveStatusSet(tx, project)) };
    });
    const replayed = bound.status === "replayed";
    if (!replayed && bound.receipt.action === "take") logTaskCreated(dataDir, project, bound.task);
    return {
      status: replayed ? 200 : 201,
      body: {
        binding: { provider: scope.provider, issueId, project, ...bound.receipt },
        task: bound.task,
        replayed,
      },
    };
  }

  async intake(input: {
    projectId: string;
    sourceId: string;
    source: JiraSourceConfig;
    signal: AbortSignal;
    issues: readonly JiraIssue[];
    dataDir: string;
    isInstalled(): boolean;
  }): Promise<void> {
    const { projectId, sourceId, source, signal, issues, dataDir } = input;
    const isActive = (): boolean => {
      const active = this.deps.getConfig();
      return (
        input.isInstalled() &&
        !signal.aborted &&
        active.dataDir === dataDir &&
        active.projects[projectId]?.sources[sourceId] === source
      );
    };
    if (!isActive()) return;
    const site = jiraSiteIdentity(source.baseUrl);
    if (!site) throw new Error("Jira task intake requires a valid Jira site");
    const scope: JiraIssueScope = { projectId, provider: "jira", organizationId: site };
    const now = new Date().toISOString();
    const storeModule = await import("../task-store.js");
    if (!isActive()) return;
    const created = runTaskTransaction(storeModule, dataDir, (tx) => {
      if (!isActive()) return [];
      const taskIds: string[] = [];
      for (const issue of issues) {
        const claim = claimTaskIssue(
          tx,
          scope,
          issue.id,
          takeIssue(projectId, issue, "configured-intake", now),
        );
        if (claim.status === "claimed") taskIds.push(claim.receipt.taskId);
      }
      return taskIds.map((taskId) => {
        const task = tx.get(projectId, taskId);
        if (!task) throw taskNotFoundError(projectId, taskId);
        return task;
      });
    });
    for (const task of created) logTaskCreated(dataDir, projectId, task);
  }
}
