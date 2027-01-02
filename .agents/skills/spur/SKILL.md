---
name: spur
description: Spur orchestrates AI coding agents (claude/codex/cursor/opencode) via CLI, daemon, web UI, or Telegram. Use when spawning, messaging, automating, or configuring a session, tmux pane, or Spur config. Don't use for driving an agent's CLI, or plain git worktree work.
hostInstall: true
---

SPUR

WHAT SPUR IS

  CLI plus a local HTTP daemon, default `127.0.0.1:4310`, plus a web UI.
  "spawn an agent" means this, not the built-in Agent/Task tool.
  Agents `claude`, `codex`, `cursor`, `opencode` launch full-access, each in a detached tmux pane inside a `git worktree`.
  Global fields in a project `spur.yaml` are silently discarded; put them in `~/.spur/config.yaml`.

INTERFACES

  CLI: `spur --help`, then `spur <command> --help`.
  Default to plain `spur send`; use `--interrupt` only to correct course, start message with instruction to check working state before continuing; confirmation, unknown delivery and interrupt guard: docs/commands.md#send-queue.
  `$SPUR_SESSION_TOOL_DIR` holds the session-bound wrappers; `ls "$SPUR_SESSION_TOOL_DIR"` enumerates them. Call each as `"$SPUR_SESSION_TOOL_DIR/<tool>"`, never bare.
  Read `spur-self-destruct` usage only with `--help`; contract: docs/commands.md#session-tools-and-environment.
  Session variables: `env | grep '^SPUR_'`.
  Agent launch identity contract: `docs/commands.md#session-tools-and-environment`.
  Session branch rename and repair: docs/commands.md#session-tools-and-environment; docs/daemon-api.md#session-routes.
  New session branch upstreams: docs/commands.md#spawn.
  Manual-wake response fields: `docs/daemon-api.md`.
  Cold composer readiness and admission, handoff activation holds, queue removal, failed-submit retry: `docs/daemon-api.md#session-routes`.
  Task outcomes, input blocking, completion, final-answer delivery: `docs/commands.md#todo-snapshot`; acceptance: `docs/daemon-api.md`.
  Ask a human: `"$SPUR_STATUS_COMMAND" needs_input --revision <rev> --question "<text>"`. Name the blocker and exact input in each `--question`. Batch all open questions in one request. Never use native question tools such as Claude AskUserQuestion or Codex request_user_input. Options, images and challenge-bound interface answers: `docs/commands.md#todo-snapshot`.
  Closeout archive (`complete` only, never `kill`; one version per complete), `spur closeout show|get|list --link`: `docs/commands.md#todo-snapshot`. Selection and limits: `docs/configuration.md#field-reference`.
  Project tasks, agents, queue, assignment and retention: `docs/commands.md#task`, `docs/daemon-api.md#task-routes`.
  Jira and Linear Backlog binding routes: `docs/daemon-api.md#task-routes`; Jira `taskIntake` and `projects.<id>.linearBacklog`: `docs/configuration.md#field-reference`.
  Session task: `$SPUR_TASK` (id in `$SPUR_PROJECT`); `spur spawn --task <id>` joins the task worktree, one writer, `--restrict-writes` to read: `docs/commands.md#spawn`.
  Waiting reminders and escalation: `docs/configuration.md#automatic-reminders`.
  Trigger auto-close policy and deprecated config alias: `docs/configuration.md#field-reference`.
  Edit, pause or resume scheduled jobs through footer Cron or MCP; docs/configuration.md, docs/daemon-api.md.
  Spur ToDo: ledger starts empty unless a handoff moved open/held items in; the agent adds one item per step, before the step, and resolves it after. Empty or open/held work refuses an agent's own completion and self-destruct, an empty ledger its own handoff — `todo_ledger_empty`/`todo_open_work` (409); open/held work never refuses handoff, it moves to the successor; agent handoff of another session requires a stalled target (`403 handoff_target_not_stalled`); a human `complete`/`handoff` from the CLI or UI is never blocked. Waiting on another PR or session: `hold --wait-pr <url>|--wait-session <id>`, Spur wakes holder once. Ledger contract and hold release: `docs/commands.md#todo-snapshot`.
  Work snapshots: `"$SPUR_SNAPSHOT_COMMAND" write --file <path|-> [--final]` stores full Markdown snapshot as next version; with `projects.<id>.snapshots.requireFinal`, agent complete/self-destruct need `--final` snapshot, self-handoff of a running source any snapshot, newer than last ToDo change — `work_snapshot_required` (409). Agent working over `projects.<id>.snapshots.freshnessMinutes` past latest snapshot gets snapshot request, ahead of ToDo reminders; `projects.<id>.snapshots.enabled: false` stops requests. Read any session's, archived too: `spur snapshot show|list|latest --link`; shared reads omit unfinished writes, carry freshness, never wake. Contract: `docs/commands.md#todo-snapshot`, `docs/snapshots.md`.
  Telegram: bot DM for commands/spawn, agent communication in owned forum topics. Instance default reaches unbound agents, including Shepherd, on first reply or attention. Default: `docs/configuration.md#field-reference`. Binding, handoff and orphan reports: `docs/configuration.md#telegram-binding`. Diagnostics, sends and human-only `spur source settle` for an unknown topic create: `docs/commands.md#source`.
  Native Telegram calls to sandbox Shepherd: docs/telegram-calls.md.
  Provider quota windows and session token totals: `spur usage`; docs/commands.md#usage.
  Manual rate-limit clear, human-only usage-limit override: docs/commands.md#usage, docs/commands.md#spawn; docs/daemon-api.md#session-routes.
  Mute unwanted auto-pings with `spur auto-ping mute <handle>`, handle from the ping footer. `--for <dur>` and `--forever` need `--reason`. Modes and resume: `docs/commands.md#auto-ping`; API: `docs/daemon-api.md`.

SAFETY

  A daemon on the default port is someone's production instance. Never `daemon start|stop`, kill, or direct-HTTP a daemon you did not start; never repoint `--config` at `~/.spur/config.yaml`.
  Run non-default-instance CLI calls from a neutral cwd — `spawn`/`list` auto-connect the nearest `spur.yaml` upward from cwd and spawn real sessions.
  Never run `gc --execute` against a data dir you do not own; a bare `gc` is the dry run.
  Never run `cache --prune --yes` on a host running agents you do not own; a bare `cache` or `cache --prune` is a dry run.
  Never run `disk-gc --execute` (or `--browser-revisions`) on a host running agents you do not own; a bare `disk-gc` is the dry run.
  `--expose-web` binds `0.0.0.0`, public.
  Agents run full-access — any untrusted prompt from Telegram, GitHub, Jira, or webhook runs arbitrary commands as the daemon user.
  Token budgets, session overrides, and installed Cursor hook: docs/configuration.md. Unknown usage never blocks execution.
  Treat project `spur.yaml` as code: `script` commands run as daemon user.
  Start dev servers with `"$SPUR_SESSION_TOOL_DIR/spur-sidecar" --name <name>`, never a bare dev-server command.
  Combined/standalone isolated stands (drop default spawn.steps; pass `--step`): docs/commands.md#sidecars and Session tools; source selection/TEST attachment: docs/configuration.md.
  Read ports with `"$SPUR_SESSION_TOOL_DIR/spur-sidecar" ports`; Open contract: docs/commands.md#sidecars. Never grep `/proc` or session state for ports.
  Use per-port `listening` for a TCP listener; `alive` describes the pane. Contract: docs/commands.md#sidecars.
  Late sidecar exits show in `spur service logs`; `sidecar start` names a rejected worktree `spur.yaml`: docs/commands.md#sidecars, docs/configuration.md.
  Sidecar that detaches containers or daemons: set `sidecars.<name>.stopCommand`: docs/configuration.md.

DOCS

  Doc index: https://raw.githubusercontent.com/ashugaev/spur/main/README.md
  Any path under `docs/` resolves as https://raw.githubusercontent.com/ashugaev/spur/main/<path>
  Commands, session tools/variables, list/feed links: docs/commands.md
  Cursor send correlation and retained acknowledgement baselines: docs/commands.md, docs/daemon-api.md.
  Send outcomes, input holds, consent-held sends and subscription delivery: docs/commands.md#send-queue, docs/daemon-api.md#session-routes.
  Review feedback, partial thread outcomes, accepted reply resolution, recovery, package checks: docs/commands.md
  Routes, Shepherd reuse, session transitions/reset times, PR reviewer metadata, bounded conversation pages, pre-flight batches, lifecycle receipts, terminal restart, restore cancellation, handoff exit proof and Restore inspection, wake cancellation, idempotent spawn/handoff retries: docs/daemon-api.md
  Session summary and recovery restrictions, read retries, history revisions, unworked backlog and guarded Take: docs/daemon-api.md#session-routes.
  Config, admission, runtime recovery, trigger-spawn retry, reviewer Apps and protected consent, pane-child fallback, OpenCode heartbeat: docs/configuration.md; approval and CI success wakes: docs/configuration.md#events
  GitHub PR feedback attribution, ownership and custom markers: docs/configuration.md#field-reference
  Jira backlog linked-issue visibility: docs/configuration.md#field-reference
  Native PR alert ownership: docs/configuration.md#pr-alert-ownership.
  Closeout takeover, inherited trigger permissions, blocked-trigger notices: docs/commands.md, docs/configuration.md.
  Model, effort, and launch warnings: docs/commands.md, docs/configuration.md#events, docs/daemon-api.md.
  Saved accounts and rotation: docs/claude-accounts.md. Project-scoped native account selection and preview authorization: docs/daemon-api.md. Preflight fallback: docs/configuration.md#field-reference.
  Automatic updates and retry policy: docs/configuration.md#auto-update
  Full-access MCP: Pages source binding, backend controls/logs, cached attached PR status; setup: docs/mcp.md
  Interactive session snippets: docs/snippets.md; SDK and components: docs/spur-sdk.md
  Pages, source sync, home-screen identity: docs/pages.md; stores: docs/stores.md; agent chat: docs/daemon-api.md#store-routes-page-routes

EDITING THIS FILE

  Reader has no checkout; resolve each doc path through the rule above, never a relative link.
  Context only, never mechanism, repo internals, or a command/config field/workflow another doc owns.
