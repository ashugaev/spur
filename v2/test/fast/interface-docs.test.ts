import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

async function readRepoFile(path: string): Promise<string> {
  return readFile(resolve(repoRoot, path), "utf8");
}

describe("published interface contracts", () => {
  it("branch binding: documents session rename and repair surfaces", async () => {
    const [commands, api, skill, mirror] = await Promise.all([
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/daemon-api.md"),
      readRepoFile(".agents/skills/spur/SKILL.md"),
      readRepoFile(".claude/skills/spur/SKILL.md"),
    ]);
    expect(commands).toContain("spur branch rename");
    expect(commands).toContain("--session");
    expect(commands).toContain("spur-branch rename");
    expect(api).toContain("POST /sessions/:id/branch/rename");
    expect(skill).toContain("docs/commands.md#session-tools-and-environment");
    expect(skill).toBe(mirror);
  });

  it("links native Telegram call workflow and source-free launcher opt-out", async () => {
    expect(await readRepoFile("README.md")).toContain("docs/telegram-calls.md");
    expect(await readRepoFile("docs/commands.md")).toContain("SPUR_ISOLATED_WITHOUT_TELEGRAM");
    expect(await readRepoFile("docs/configuration.md")).toContain("voice-call");
    expect(await readRepoFile(".agents/skills/spur/SKILL.md")).toContain("docs/telegram-calls.md");
    expect(await readRepoFile(".claude/skills/spur/SKILL.md")).toBe(
      await readRepoFile(".agents/skills/spur/SKILL.md"),
    );
  });
  it("documents the work snapshot surface", async () => {
    const [commands, configuration, daemonApi, skill, snapshots, readme, docsSkill, docsSkillCopy] =
      await Promise.all([
        readRepoFile("docs/commands.md"),
        readRepoFile("docs/configuration.md"),
        readRepoFile("docs/daemon-api.md"),
        readRepoFile(".claude/skills/spur/SKILL.md"),
        readRepoFile("docs/snapshots.md"),
        readRepoFile("README.md"),
        readRepoFile(".claude/skills/docs/SKILL.md"),
        readRepoFile(".agents/skills/docs/SKILL.md"),
      ]);
    expect(commands).toContain("SPUR_SNAPSHOT_COMMAND");
    expect(commands).toContain("spur snapshot write");
    expect(commands).toContain("latest --link");
    expect(snapshots).toContain("spur snapshot write");
    expect(snapshots).toContain("freshnessMinutes");
    expect(readme).toContain("docs/snapshots.md");
    expect(configuration).toContain("snapshots.md");
    expect(configuration).toContain("projects.<id>.snapshots.enabled");
    expect(docsSkill).toContain("docs/snapshots.md");
    expect(docsSkillCopy).toBe(docsSkill);
    expect(configuration).toContain("projects.<id>.snapshots.maxBytes");
    expect(configuration).toContain("projects.<id>.snapshots.requireFinal");
    expect(configuration).toContain("projects.<id>.snapshots.freshnessMinutes");
    for (const route of [
      "GET /sessions/:id/snapshots",
      "POST /sessions/:id/snapshots",
      "GET /sessions/:id/snapshots/:version",
      "GET /snapshots/latest",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
    expect(daemonApi).toContain("work_snapshot_required");
    expect(skill).toContain("SPUR_SNAPSHOT_COMMAND");
  });
  it("documents launcher-owned isolated UI discovery environment", async () => {
    const commands = await readRepoFile("docs/commands.md");
    expect(commands).toContain("SPUR_ISOLATED_CONFIG");
    expect(commands).toContain("SPUR_ISOLATED_UI_ENDPOINT_FILE");
    expect(commands).toContain("SPUR_ISOLATED_DAEMON_PID");
    expect(commands).toContain("SPUR_ISOLATED_DAEMON_STARTTIME");
    expect(await readRepoFile("docs/configuration.md")).toContain("v2/src/ports.ts");
  });
  it("names isolated Telegram fixture inputs, stdin seed, and readiness failures", async () => {
    const commands = await readRepoFile("docs/commands.md");
    const configuration = await readRepoFile("docs/configuration.md");
    expect(commands).toContain("isolated-ui");
    expect(commands).toContain("--telegram-env-stdin");
    expect(commands).toContain("Telegram NOT_CONNECTED/missing-fixture");
    expect(commands).toContain("Telegram NOT_CONNECTED/owner-busy");
    for (const field of ["BOT_TOKEN", "CHAT_ID", "ALLOWED_USERS", "ALLOWED_CHATS"])
      expect(configuration).toContain(`TELEGRAM_TEST_${field}`);
  });
  it("documents store routes, the db command and links the store doc", async () => {
    const [readme, commands, daemonApi, stores] = await Promise.all([
      readRepoFile("README.md"),
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/daemon-api.md"),
      readRepoFile("docs/stores.md"),
    ]);
    expect(readme).toContain("docs/stores.md");
    expect(commands).toContain("## db, page");
    expect(commands).toContain("spur db <page:<id>|session:<sid>>");
    for (const route of [
      "GET /stores/:store/docs/:collection",
      "POST /stores/:store/docs/:collection",
      "GET /stores/:store/docs/:collection/:docId",
      "POST /stores/:store/docs/:collection/:docId",
      "PATCH /stores/:store/docs/:collection/:docId",
      "DELETE /stores/:store/docs/:collection/:docId",
      "POST /stores/:store/query/:collection",
      "GET /stores/:store/changes",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
    expect(daemonApi).toContain("## Store routes");
    for (const name of ["page:<pageId>", "session:<sid>", "_actions", "_state", "expectedRev"])
      expect(stores).toContain(name);
    const envelope = await readFile(
      resolve(repoRoot, "v2/test/fixtures/spur-action-envelope.txt"),
      "utf8",
    );
    expect(stores).toContain(envelope.trimEnd());
    expect(commands).toContain("spur db <store> done <action-id>");
    for (const route of [
      "POST /stores/:store/actions",
      "POST /stores/:store/actions/:actionId/complete",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
  });

  it("documents page routes, the page command and links the pages doc", async () => {
    const [readme, commands, daemonApi, pages] = await Promise.all([
      readRepoFile("README.md"),
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/daemon-api.md"),
      readRepoFile("docs/pages.md"),
    ]);
    expect(readme).toContain("docs/pages.md");
    expect(commands).toContain("spur page create <id>");
    for (const route of [
      "GET /pages",
      "POST /pages",
      "DELETE /pages/:id",
      "GET /pages/:id/files/:path",
      "GET /pages/:id/events",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
    for (const name of ["page.yaml", "/p/<id>/", "spur-sdk.md", "reload", "spur-page-<id>"])
      expect(pages).toContain(name);
    for (const route of [
      "POST /stores/:store/agent/send",
      "GET /stores/:store/agent/messages",
      "GET /stores/:store/agent/status",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
    const configuration = await readRepoFile("docs/configuration.md");
    expect(configuration).toMatch(/sessionPrefix[^\n]*`pg-\*`[^\n]*`spur-page-\*`/);
  });

  it("documents snippet protocol 2 and the shared SDK, linked from README and both skills", async () => {
    const [readme, snippets, sdk, skill] = await Promise.all([
      readRepoFile("README.md"),
      readRepoFile("docs/snippets.md"),
      readRepoFile("docs/spur-sdk.md"),
      readRepoFile(".claude/skills/spur/SKILL.md"),
    ]);
    expect(readme).toContain("docs/spur-sdk.md");
    expect(skill).toContain("docs/spur-sdk.md");
    expect(skill).toContain("docs/stores.md");
    expect(snippets).not.toContain("spur-snippet-action");
    expect(snippets).not.toContain("respondsToRequestId");
    for (const name of ['"protocolVersion": 2', "`store`", "[spur-action v1]", "spur-sdk.md"])
      expect(snippets).toContain(name);
    for (const name of ["agent.invoke", "agent.send", "db.collection", "state.set", "<spur-chat"])
      expect(sdk).toContain(name);
  });

  it("documents the closeout archive surface", async () => {
    const [commands, configuration, daemonApi, claudeSkill, agentsSkill] = await Promise.all([
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/configuration.md"),
      readRepoFile("docs/daemon-api.md"),
      readRepoFile(".claude/skills/spur/SKILL.md"),
      readRepoFile(".agents/skills/spur/SKILL.md"),
    ]);
    for (const route of [
      "GET /sessions/:id/closeout",
      "GET /sessions/:id/closeout/files/:path",
      "GET /closeouts",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
    expect(daemonApi).toContain("closeout_corrupt");
    for (const key of ["enabled", "include", "maxBytes", "retentionDays"])
      expect(configuration).toContain(`projects.<id>.closeout.${key}`);
    expect(configuration).toContain("session.closeout_archive.{failed,expired,unverified}");
    expect(commands).toContain("spur closeout show");
    expect(commands).toContain("`kill` archives nothing");
    expect(claudeSkill).toContain("spur closeout show|get|list --link");
    expect(agentsSkill).toBe(claudeSkill);
  });

  it("documents closeout ownership in command docs", async () => {
    const commands = await readRepoFile("docs/commands.md");

    expect(commands).toMatch(/SPUR_CLOSEOUT_OWNER=1[^\n]*`0`/);
  });

  it("documents auto-ping CLI names, daemon routes, source support, and agent interface", async () => {
    const [commands, daemonApi, configuration, agentSkill, claudeSkill] = await Promise.all([
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/daemon-api.md"),
      readRepoFile("docs/configuration.md"),
      readRepoFile(".agents/skills/spur/SKILL.md"),
      readRepoFile(".claude/skills/spur/SKILL.md"),
    ]);

    // Surface names and flags only — behavioral semantics (TTLs, scope
    // rules, per-source control support) live in code + tests, not doc prose.
    const autoPing = commands.split("## auto-ping")[1]?.split("\n## ")[0] ?? "";
    for (const name of ["auto-ping mute", "auto-ping list", "auto-ping resume"])
      expect(autoPing).toContain(`spur ${name}`);
    for (const flag of ["--for", "--forever", "--reason", "--all"])
      expect(autoPing).toContain(flag);
    expect(autoPing).not.toContain("unsubscribe");
    expect(commands).toContain("SPUR_SESSION");
    expect(commands).toContain("--session");
    expect(daemonApi).toContain("GET /sessions/:id/auto-ping-suppressions");
    expect(daemonApi).toContain("POST /sessions/:id/auto-ping-suppressions/mute");
    expect(daemonApi).toMatch(
      /POST \/sessions\/:id\/auto-ping-suppressions\/resume`[^\n]*`400\|403\|404`/,
    );
    expect(daemonApi).not.toContain("auto-ping-suppressions/unsubscribe");
    expect(daemonApi).toContain("POST /projects/:id/preflight-batches");
    expect(configuration).toContain("projects.<id>.tokenBudget");
    expect(configuration).toContain("projects.<id>.tokenBudgetWarnOnly");
    expect(configuration).toContain("session.token_budget.exhausted");
    expect(configuration).toContain("session.token_budget.unenforced");
    expect(configuration).toContain("session.token_budget.teardown_failed");
    expect(configuration).toContain("session.wake.token_budget_blocked");
    expect(configuration).toContain(
      "cron|script|github|github-ci|gitlab|jira|sentry|service|telegram",
    );
    expect(configuration).toContain("script:item.new");
    expect(configuration).toMatch(
      /github-ci[^\n]*no auto-ping controls|no auto-ping controls[^\n]*github-ci/,
    );
    expect(agentSkill).toContain("Mute unwanted auto-pings with `spur auto-ping mute <handle>`");
    expect(agentSkill).toContain("Modes and resume: `docs/commands.md#auto-ping`");
    expect(agentSkill).toContain("API: `docs/daemon-api.md`");
    expect(claudeSkill).toBe(agentSkill);
  });
  it("documents sidecar stopCommand", async () => {
    const configuration = await readRepoFile("docs/configuration.md");
    expect(configuration).toContain("stopCommand");
    expect(configuration).toContain("session.sidecar.stop_command");
    expect(configuration).toContain("safe to repeat");
    expect(configuration).toContain("--clear-port");
    expect(await readRepoFile("docs/commands.md")).toContain("stopCommand");
    expect(await readRepoFile(".agents/skills/spur/SKILL.md")).toContain("stopCommand");
  });
  it("documents the task surface", async () => {
    const [commands, configuration, daemonApi, claudeSkill, agentSkill] = await Promise.all([
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/configuration.md"),
      readRepoFile("docs/daemon-api.md"),
      readRepoFile(".claude/skills/spur/SKILL.md"),
      readRepoFile(".agents/skills/spur/SKILL.md"),
    ]);
    for (const route of [
      "GET /tasks",
      "POST /tasks",
      "GET /tasks/:project/statuses",
      "POST /tasks/:project/statuses",
      "GET /tasks/:project/:taskId",
      "PATCH /tasks/:project/:taskId",
      "POST /tasks/:project/:taskId/status",
      "PATCH /tasks/:project/:taskId/retention",
      "POST /tasks/:project/:taskId/cleanup",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
    for (const code of [
      "task_store_busy",
      "statuses_in_use",
      "revision_conflict",
      "task_writer_busy",
      "task_worktree_conflict",
    ])
      expect(daemonApi).toContain(code);
    for (const code of ["task_writer_busy", "task_worktree_conflict"])
      expect(commands).toContain(code);
    expect(configuration).toContain("session.task.hold_check_failed");
    expect(daemonApi).toContain("`cursor`");
    expect(daemonApi).toContain("`limit`");
    const taskCommands = commands.split("\n## task\n")[1]?.split("\n## ")[0] ?? "";
    for (const text of [
      "spur task create",
      "`list`",
      "show <taskId>",
      "status <taskId> <statusId>",
      "update <taskId>",
      "spur task archive <taskId>",
      "unarchive <taskId>",
      "retention <taskId> (--days <n> | --keep)",
      "cleanup <taskId> [--apply <preview-token>]",
      "statuses list",
      "statuses set",
      "SPUR_PROJECT",
    ])
      expect(taskCommands).toContain(text);
    expect(commands).toContain("spur task-status");
    for (const event of ["created", "updated", "status_changed", "statuses_changed"])
      expect(configuration).toContain(event);
    expect(configuration).toContain("task.{created,updated,status_changed,statuses_changed}");
    expect(claudeSkill).toContain("`docs/commands.md#task`");
    expect(claudeSkill).toContain("`docs/daemon-api.md#task-routes`");
    expect(claudeSkill).toBe(agentSkill);
  });
  it("documents session task binding", async () => {
    const [commands, configuration, daemonApi, claudeSkill, agentSkill] = await Promise.all([
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/configuration.md"),
      readRepoFile("docs/daemon-api.md"),
      readRepoFile(".claude/skills/spur/SKILL.md"),
      readRepoFile(".agents/skills/spur/SKILL.md"),
    ]);
    expect(commands).toContain("$SPUR_TASK");
    expect(commands).toContain("--task <id>");
    expect(daemonApi).toContain("`taskId`");
    expect(daemonApi).toContain("task_not_found");
    expect(configuration).toContain("session.task.bind_failed");
    expect(claudeSkill).toContain("$SPUR_TASK");
    expect(claudeSkill).toBe(agentSkill);
  });
  it("documents task-owned session data", async () => {
    const [commands, configuration, daemonApi, snapshots, agentSkill, claudeSkill] =
      await Promise.all([
        readRepoFile("docs/commands.md"),
        readRepoFile("docs/configuration.md"),
        readRepoFile("docs/daemon-api.md"),
        readRepoFile("docs/snapshots.md"),
        readRepoFile(".agents/skills/spur/SKILL.md"),
        readRepoFile(".claude/skills/spur/SKILL.md"),
      ]);
    for (const route of [
      "GET /tasks/:project/:taskId/snapshots",
      "GET /tasks/:project/:taskId/todo",
      "GET /tasks/:project/:taskId/journal",
      "POST /tasks/:project/:taskId/journal",
      "GET /tasks/:project/:taskId/knowledge",
      "PUT /tasks/:project/:taskId/knowledge",
      "GET /tasks/:project/:taskId/artifacts",
      "GET /tasks/:project/:taskId/artifacts/:deskId/:path",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
    for (const text of ["taskDataVersion", 'source: "task"', "truncated"])
      expect(daemonApi).toContain(text);
    expect(commands).toContain("taskDataVersion: 1");
    expect(snapshots).toContain("taskDataVersion: 1");
    expect(configuration).toContain("task.todo.torn_tail_truncated");
    expect(configuration).toContain("task.journal.append_failed");
    expect(commands).toContain("spur task note");
    expect(commands).toContain("knowledge set --file");
    expect(agentSkill).toBe(claudeSkill);
  });

  it("documents ToDo wait flags", async () => {
    const [commands, configuration, daemonApi, claudeSkill, agentSkill] = await Promise.all([
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/configuration.md"),
      readRepoFile("docs/daemon-api.md"),
      readRepoFile(".claude/skills/spur/SKILL.md"),
      readRepoFile(".agents/skills/spur/SKILL.md"),
    ]);
    for (const text of ["--wait-pr", "--wait-session"]) {
      expect(commands).toContain(text);
      expect(claudeSkill).toContain(text);
    }
    expect(daemonApi).toContain("waitFor");
    for (const event of [
      "wait_wake_sent",
      "wait_wake_skipped",
      "wait_wake_failed",
      "wait_check_failed",
    ])
      expect(configuration).toContain(event);
    expect(agentSkill).toBe(claudeSkill);
  });

  it("documents task agent definitions, manual runs and their events", async () => {
    const [commands, configuration, daemonApi] = await Promise.all([
      readRepoFile("docs/commands.md"),
      readRepoFile("docs/configuration.md"),
      readRepoFile("docs/daemon-api.md"),
    ]);
    for (const route of [
      "GET /tasks/:project/agents",
      "GET /tasks/:project/agents/:agentId",
      "PUT /tasks/:project/agents/:agentId",
      "DELETE /tasks/:project/agents/:agentId",
      "POST /tasks/:project/:taskId/runs",
    ])
      expect(daemonApi).toContain(`\`${route}\``);
    for (const code of [
      "copy_limit_reached",
      "run_key_conflict",
      "statuses_referenced",
      "agent_not_found",
      "invalid_agent",
    ])
      expect(daemonApi).toContain(code);
    for (const text of [
      "spur task agents list",
      "spur task run <taskId> --agent <id>",
      "--on-done",
    ])
      expect(commands).toContain(text);
    for (const event of ["task.agent.{saved,deleted}", "task.run.{started,on_done_skipped}"])
      expect(configuration).toContain(event);
  });

  it("documents Jira and Linear Backlog binding surfaces", async () => {
    const [configuration, daemonApi] = await Promise.all([
      readRepoFile("docs/configuration.md"),
      readRepoFile("docs/daemon-api.md"),
    ]);
    expect(daemonApi).toContain("`GET /backlog/linear`");
    expect(daemonApi).toContain("`POST /backlog/linear/bindings`");
    expect(daemonApi).toContain("`POST /backlog/jira/bindings`");
    expect(configuration).toContain("projects.<id>.linearBacklog.");
    expect(configuration).toContain("linearBacklog");
    expect(configuration).toContain("projects.<id>.sources.<sourceId>.taskIntake");
    const [skill, mirror] = await Promise.all([
      readRepoFile(".claude/skills/spur/SKILL.md"),
      readRepoFile(".agents/skills/spur/SKILL.md"),
    ]);
    expect(skill).toContain("projects.<id>.linearBacklog");
    expect(skill).toContain("taskIntake");
    expect(skill).toBe(mirror);
  });
});
