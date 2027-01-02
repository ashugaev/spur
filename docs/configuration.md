# Configuration

> Scope: config layers, fields, sources, triggers, events — names and defaults only. Schema/validation, merge order, and every behavioral rule not stated here: `v2/src/config.ts`. Any config or interface change updates this file in the same change.

Instance selection: `--config` > `SPUR_CONFIG` > private `~/.spur/installed-instance.json` (`0600`, `{configPath}`) > `~/.spur/config.yaml`; `v2/src/config.ts`, `v2/src/installed-instance.ts`.
Project config: nearest `spur.yaml`/`spur.yml`, `projects:` only; merge/per-session resolution: `v2/src/config.ts`; voice: [voice.md](voice.md). A session worktree `spur.yaml` ignores `sources`, `triggers`, `backlog`, `linearBacklog`; a file that fails any other field or lacks `projects.<id>` leaves the daemon project config in effect.

Spur ToDo is always on, no config field. See [todo](commands.md#todo-snapshot).
OpenCode worker heartbeat expiry: session state `error`; `v2/src/agents/opencode.ts`, `v2/src/session-service.ts`.
Session-state subscriptions accept `completed` for retained task completion; lifecycle closure remains separate — `v2/src/types.ts`, `v2/src/task-status.ts`.
`mcp.port` (instance-only, `1..65535`, loopback, default first port from `4311` distinct from daemon/UI): `v2/src/config.ts`, `v2/src/ports.ts`; [MCP](mcp.md).
`SPUR_MCP_TUNNEL_PROFILE`, `CONTROL_PLANE_API_KEY`, `SPUR_MCP_TUNNEL_ENV_FILE`: `v2/src/mcp-tunnel.ts`; [tunnel setup](mcp.md#connect-openai-products).
Reviewer App JSON `repositories`, `receiptRoot`, `code|browser.{appId,keyPath}`: caller-owned `--app-config` file; `v2/src/review-app.ts`.
`SPUR_REVIEW_APP_CONFIG`: daemon-side reviewer App JSON; `repositories` allowlist required for interface requests/answers; full App config required to publish consent for the union of required lane scopes and for [lane BLOCKED wakes](#events) — `v2/src/review-interface-consent.ts`, `v2/src/review-app.ts`.
Admission variables `SPUR_CODE_REVIEW_ACTOR`, `SPUR_BROWSER_REVIEW_ACTOR`: distinct bot actor IDs; `.github/workflows/ci-ready-admission.yml`.
`dataDir/task-principals.json` stores the daemon-owner-only registry `{principals:[{id,verifier,projects:{<project>:member|project-operator}}]}` with a lowercase SHA-256 hex `verifier` for each out-of-band bearer token (atomic replacement followed by daemon restart) — `v2/src/task-authority.ts`.
`SPUR_TASK_ACCESS_TOKEN` supplies the private bearer for [task commands](commands.md#task) over loopback (direct API over loopback or protected TLS termination, live activation on a trusted host with a confined legacy control plane) — `v2/src/client.ts`, `v2/src/task-authority.ts`.

## Config registry

Registered project config paths persist in `config-registry.json` under `dataDir`; a config inside `worktreeDir` is never registered. `spur doctor`'s `config-registry` check flags dead/worktree-internal entries. Mechanics: `v2/src/registry.ts`.

A defaultBranch fast-forward that changes a registered `spur.yaml` reloads the registry within 5 min (`daemon.registry.reloaded`); checkout off `defaultBranch` or with uncommitted changes logs `daemon.project.checkout_{drift,restored}` once per episode, state in `<dataDir>/project-checkout-alerts.json`: `v2/src/project-checkout.ts`.
Only a defaultBranch fast-forward of the project checkout triggers the reload; session-branch merges and manual saves do not. A reload that would drop or reassign an active project, or drop a registration, is refused: active projects stay; `spur connect` applies it, or `spur disconnect` when the config file is gone. A failing reload retries at most 3 times per config content, then logs one `daemon.registry.warning`.

## Local project config

`spur doctor --scaffold` writes a minimal `spur.yaml`. Copyable baseline: [spur.yaml.example](../v2/spur.yaml.example).

## Minimal example

```yaml
server:
  port: 4310
dataDir: ~/.spur
worktreeDir: ~/.spur/worktrees
defaultAgent: claude
projects:
  backend-api:
    path: ~/backend-api
    defaultBranch: main
    sessionPrefix: api
```

Full field-by-field shape: [spur.yaml.reference](../v2/spur.yaml.reference).

## selfDestruct, steps

`selfDestruct.enabled: true` on a spawn injects a `spur-self-destruct` instruction after task completion; `conditions` default: every prompt objective done. `steps` sends "step N/total" plus the prompt. Pipeline events: `session.pipeline.step_sent`, `.completed`, `.errored`, `.stalled`, `.step_not_landed`.

## Desk groups

`spawnDeskGroup: true` (trigger-level) fans one trigger into multiple sessions sharing one workspace: slots, artifacts, non-MCP sidecars shared; transcript, agent process, MCP sidecar per member. Same sharing applies to the two sides of a handoff. Detail: `v2/src/session-desk.ts`.

## Modes

A mode is a prompt suffix naming a skill, set via `projects.<id>.modes.<name>.{skill,default}`, resolved at spawn from `--mode` / request / trigger `spawn.mode` / project `default: true`. Carried forward by respawn/handoff/restore.

## Telegram binding

`chatId<0` selects canonical agent forum; missing/positive `chatId` disables agent communication; `allowedUsers`/`allowedChats` gates manual access — `v2/src/session-service.ts`, `v2/src/event-sources/telegram.ts`.
Task launch, attention cards, topic lifecycle: [`/new`, `/work`, `/complete`, `/kill`](commands.md#source-reply); complete/kill topic deletion requires bot administrator `can_delete_messages`.
A daily daemon sweep deletes topics still bound to completed/killed/archived/missing sessions (20 sessions per sweep, first sweep 24h after first boot) and posts a `removed by daily cleanup` notice in the group main topic — `v2/src/session-service.ts`.
[`source reply`](commands.md#source-reply), declared questions, menus and consent use the session-owned topic selected by valid binding or instance default — `v2/src/session-service.ts`.
Handoff retains its source or selects the instance default for a successor-owned topic; unresolved predecessor allocations block handoff — `v2/src/session-service.ts`.
DMs support commands/spawn tasks; existing-agent text, buttons and voice outside assigned topic redirect without delivery — `v2/src/event-sources/telegram.ts`.
Telegram attachments (photo/document/audio/video/animation/voice/video_note/sticker): spawn/followup artifact references, optional captions, 10 files × 5 MiB; grouped albums reject late members — `v2/src/event-sources/telegram.ts`, `v2/src/types.ts`.
Failed inbound update from an allowed user answers `Message not delivered. Send it again.` once in the same chat/topic (a forum-topic session lookup failure replaces the delivery ack); taps on buttons older than 48h answer in the group main — `v2/src/event-sources/telegram.ts`.
`/spawn` creates its own canonical topic; `/watch` and `/work` Continue return topic links; `/unwatch` removes selected binding and retains topic — `v2/src/event-sources/telegram.ts`, `v2/src/session-service.ts`.
Daily reconciliation reports Spur-created topics without retained bindings as `source.telegram.topic_gc.managed_orphan_candidate` (Telegram presence unknown) — `v2/src/session-service.ts`.
Recorded bot-message owners: 1000 per source, oldest evicted first — `v2/src/metadata.ts`.
Pending button choices: 1000 per source; agent (`--button`) and [voice `Повторить`](voice.md#telegram-voice-notes) choices expire after 30 days, question, menu and interface-approval choices after 24h; past the cap, oldest agent offers go first, request-bound offers only when no agent offer remains, newest offer never; later replies keep earlier buttons live; a click spends its message's buttons; session cleanup retires its choices — `v2/src/metadata.ts`, `v2/src/session-service.ts`.
Assigned-topic placeholders: `Received. <label> is thinking...`, `is busy; your message is queued.`, `needs input in its terminal; your message is queued.`; next agent send edits placeholder; a reply with images deletes it after the text lands — `v2/src/event-sources/telegram.ts`, `v2/src/session-service.ts`, `v2/src/telegram-source-state.ts`.
Routine agent status changes send no Telegram notice. A declared request posts its current question ("Question i/n" when several) with photos, numbered options and buttons (none for multi-select), an interface approval with Approve/Reject buttons; a click, a typed number list or typed text answers the current question; a click leaves "Selected: X", a typed answer takes the keyboard down; a reply to another question's message gets "Answer Question i/n" — `v2/src/session-service.ts`, `v2/src/event-sources/telegram.ts`.
An accepted Spur web answer deletes the question's Telegram text and photos, subject to Telegram's deletion limits — `v2/src/session-service.ts`.
Unknown topic create (timeout, reset, 5xx, malformed result): no topic until [`spur source settle`](commands.md#source); each declared question, menu or interface approval posts once to General as labeled text, no buttons or photos, across restarts; reply spawns nothing, answer in web UI or `spur answer`; resolve or connect failure before send counts as not created, next notice retries; `source.telegram.notify_failed` names create cause, token redacted — `v2/src/session-service.ts`, `v2/src/telegram-source-state.ts`.
Queued Telegram sends suppress ToDo nudges — `v2/src/session-service.ts`.
Assigned-topic typing: delivered, unanswered messages while session works; 10 min cap — `v2/src/session-service.ts`.
Agent Markdown: bold, strike, inline/fenced code, HTTP(S) links and headings render as HTML; Telegram parse rejection retries plain text — `v2/src/telegram-markdown.ts`, `v2/src/telegram-source-state.ts`.
Forum topic names: task title, session id, agent; names capped at 128 UTF-16 units with identity preserved when it fits; explicit title edits rename topics or retry unsettled renames — `v2/src/session-service.ts`.
Generated Telegram launch instructions require source `chatId<0` and a permitted matching `telegram:message` send trigger — `v2/src/session-service.ts`.

## Event log retention

`events.jsonl`, `user-actions.jsonl` under `dataDir`, sharded per session. `eventLog`/`userActionLog` cap+rotate via `hotBytes`/`shardHotBytes`/`retainArchives`; `eventLog.collapseWindowMs` (default `60000`) collapses repeated warn/error. Instance config only.

## Field reference

- `telegram.defaultSource.{projectId,sourceId}` (instance only, optional): existing inline or registered Telegram forum source; omitted selects the sole eligible source, several require explicit selection, none disables unbound routing; valid bindings take precedence — `v2/src/config.ts`, `v2/src/telegram-routing.ts`.
- `server.host` (`127.0.0.1`), `server.port` (`4310`, non-default config path refuses to bind it — [`daemon`](commands.md#daemon)).
- `dataDir` (`~/.spur`), `worktreeDir` (`~/.spur/worktrees`), `projectsRoot` (`<dataDir>/projects`).
- `defaultAgent` (`claude|codex|cursor|opencode`, default `claude`).
- `ui.port` (`5555`; `spur-web.service` `PORT` env wins on mismatch, `spur doctor` warns `web-ui-port-drift`).
- `models.codexHome` (`~/.codex`, instance only). Its `models_cache.json` gates every spawn with an explicit codex model, including CLI `--model`, respawn, handoff, trigger spawn blocks and Telegram `autoSpawn`: a model absent from a non-empty cache is rejected with 400. Skipped when the cache is missing or empty, when `~/.codex/config.toml` sets a non-`openai` top-level `model_provider` or a top-level `profile`, or when project `codexArgs` pass `--oss`, `--local-provider`, `--profile`/`-p`, or a `-c`/`--config` override of `model_provider` or `profile`.
- `SPUR_CLAUDE_BIN`/`SPUR_CODEX_BIN`/`SPUR_CURSOR_BIN`/`SPUR_OPENCODE_BIN`: process env, per-agent executable override.
- `SPUR_{CLAUDE,CODEX,CURSOR,OPENCODE}_PANE_CHILD_FALLBACK` (`auto|off`, default `auto`): process env; `off` disables per-agent fallback daemon-wide; requires every wrapper launch name-matchable throughout agent lifetime — `v2/src/agents/executable.ts`.
- `tags.<name>.{description,color}`: `description` required, instance only.
- `authRotation.autoRotateOnRateLimit` (`true`, instance only): seeds new provider pools; existing pool choices persist independently; a pool with no ready account launches with host authorization; `v2/src/config.ts`, `v2/src/auth-accounts.ts`.
- `authRotation.{cooldownMinutes 60, maxRotationsPerEpisode 2}` (non-negative integers, instance only): shared account cooldown and session episode limits; `v2/src/config.ts`, `v2/src/auth-proxy.ts`.
- `authRotation.switchAuth` (`false`, instance only): legacy Claude session-switch UI only; managed switching stays available; `v2/src/session-service.ts`, [accounts](claude-accounts.md).
- `authRotation.leaseUrl` (unset, instance only, `http://127.0.0.1:<port>` only): lease accounts from that daemon's pool; needs a daemon started by the isolated owner; [leased sessions](claude-accounts.md#per-session-switch); `v2/src/auth-lease.ts`.
- `diskRetention.warnFreeGb` (`10`, instance only, drives `doctor`'s `home-disk-headroom`).
- `rateLimitReactivation.afterHours` (`0`, instance only).
- `staleAfterMinutes` (`720`, instance/per-project). See [Stale mode](#stale-mode).
- `autoUpdate` (`false`, instance only). See [Auto update](#auto-update).
- `sessionGc.{enabled false, olderThanDays 30, intervalMinutes 360, maxGroupsPerSweep 20, statuses [completed,killed,stopped]}`: [`spur gc`](commands.md#gc).
- `artifactRetention.{enabled false, olderThanDays 30, intervalMinutes 360, maxAnchorsPerSweep 20, maxBytesPerSession 2147483648, maxFilesPerSession 500}`: [Artifact retention](#artifact-retention).
- `sidecarGc.{enabled true, idleTtlMinutes 120, maxAgeWarnMinutes 360}`: [Sidecar reaping](#sidecar-reaping).
- `runtimeRecovery.enabled` (`true`, instance only, hot reload): bounded automatic restore after recent observed runtime loss; protected or unconfirmed input blocks recovery; policy/limits: `v2/src/runtime-recovery.ts`, `v2/src/session-service.ts`.
- `diskBudget.{enabled false, intervalMinutes 360, warnAttributableGb 60, npmCacheMaxGb 20, buildCacheOlderThanDays 14, maxWorktreesPerSweep 20}`: [Disk budget](#disk-budget).
- `tmux.socketName` (`spur-<server.port>`, instance only).
- `eventLog.{hotBytes 134217728, shardHotBytes 16777216, retainArchives 5, collapseWindowMs 60000}`, `userActionLog.{hotBytes 134217728, shardHotBytes 16777216, retainArchives 5}`: [Event log retention](#event-log-retention).
- `admission.{enabled true, maxLiveSessions 100, perSessionBytes 1610612736, reserveFraction 0.7}`: [Admission control](#admission-control).
- `admission.memoryGuard.{enforce false, enforceFloors true, shedEnabled true, minAvailableBytes 1073741824, minFreeSwapBytes 0, admissionFloorBytes, shedCriticalFloorBytes, pressureSomeAvg10Refuse 20, shedSwapUsedFraction 0.9}`: [Admission control](#admission-control).
- `projects.<id>.path` (required), `.defaultBranch` (`main`), `.sessionPrefix` (sanitized id; `pg-*` prefixes and `spur-page-*` project ids are reserved for page agents, [pages.md](pages.md)), `.worktree` (`true`), `.defaultAgent`, `.maxLiveSessions`, `.staleAfterMinutes`.
- `projects.<id>.tokenBudget`: optional positive integer; omission disables the per-session gross preflight+main limit. Every measured preflight attempt counts; known usage at or above the limit blocks activation, and the attention sweep stops a live session. Unknown usage or read failure stays unenforced and never blocks execution. Usage persists; raising/removing the limit or approving an override permits manual restore, never automatic resume.
- `projects.<id>.tokenBudgetWarnOnly`: boolean, default `false`; with `tokenBudget`, marks exceeded usage without blocking or stopping the session. Without `tokenBudget`, no effect. See `v2/src/config.ts`.
- `projects.<id>.restoreAfterReboot` (`false`). See [Restore after reboot](#restore-after-reboot).
- `projects.<id>.sidecars.<name>` (map, mutually exclusive with `devServer`; built-in `playwright` — [Built-in MCP sidecars](commands.md#built-in-mcp-sidecars)), `.idleTtlMinutes` ([Sidecar reaping](#sidecar-reaping)), `.ports.<id>.{env,start,end,url}` ([Sidecars](commands.md#sidecars)); `v2/src/config.ts`.
- `projects.<id>.sidecars.<name>.stopCommand`: project sidecars only. `sh -lc` in the owner worktree with the pane env (sidecar `env`, reserved port vars, `SPUR_SESSION`, `SPUR_PROJECT`, `SPUR_SIDECAR_NAME`, `SPUR_REAL_HOME`, `SPUR_SESSION_WORK_DIR`, `SPUR_PROJECT_CONFIG_PATH`) without the session tool dir. Runs before Spur signals the pane on `spur-sidecar stop`, every sidecar reap, session end (kill, complete, pause, stale park, token-budget stop, handoff, restore-failure cleanup) and the start-time reap of a dead or vanished pane, once the sidecar has started, including after the pane exited: on stop and session end when the pane is alive, a process is recorded or a port is reserved; on reap and start-time restart when the pane is alive, a process is recorded or a reserved port is still bound (a port a live sibling session also reserves does not count). A reserved port that stays bound (the command failed or another process holds it) re-triggers the command on each reap pass. Not run on cross-session `--clear-port` takeover, the terminal-owner sweep, the memory shed or the rollback of a failed start. Waits up to 30 s, then SIGKILLs its process group; failure, timeout or a missing worktree never blocks the kill. Must be safe to repeat. Must not call Spur commands for its own session or workspace: the workspace lock is held and the call blocks until the timeout. Logs `session.sidecar.stop_command` (info on success, warn otherwise). Output limits: `v2/src/event-sources/script-process.ts`.
- Repository `isolated` reserves daemon/frontend ports for one owned stand; standalone entries remain available; `spur.yaml`, `scripts/spur-isolated.sh`, [Sidecars](commands.md#sidecars).
- Isolated Telegram: retained `TELEGRAM_TEST_BOT_TOKEN`, `TELEGRAM_TEST_CHAT_ID`, `TELEGRAM_TEST_ALLOWED_USERS`, `TELEGRAM_TEST_ALLOWED_CHATS` string fields; reject known resolved supplied-project Telegram token collisions before seed/attachment, unresolved/undisclosed tokens unchecked, one local poller per bot, no production fallback; `v2/src/config.ts`, `v2/src/isolated-telegram.ts`, [Sidecars](commands.md#sidecars).
- `SPUR_ISOLATED_TELEGRAM`: `test` (default) or `off` (no TEST fixture, lease, or Telegram source); empty/invalid reject launch; set on daemon sidecar `env`, UI env does not propagate to dependency; `scripts/spur-isolated-daemon.sh`.
- `SPUR_ISOLATED_AUTH`: `local` (default, empty pool) or `host` (sets `authRotation.leaseUrl` to `127.0.0.1` and user config `server.port`, default `4310`); empty/invalid reject launch; `scripts/spur-isolated-daemon.sh`.
- `TMPDIR` isolated `owner.sock` full pathname: Linux107/Darwin103 UTF-8 bytes, checked before TEST setup; `v2/bin/isolated-daemon-owner.mjs`.
- Isolated voice: current daemon-owner readiness precedes private UI receipt; fail-closed discovery without parent helper or production fallback; `v2/src/ports.ts`, [Session tools](commands.md#session-tools-and-environment).
- Native Telegram call sidecars: `voice-daemon`, `voice-call` require configured integration inputs; direct agent tools and isolated child config: [prototype workflow](telegram-calls.md), `scripts/telegram-call/bridge.py`, `scripts/spur-isolated-daemon.sh`, `spur.yaml`.
- `projects.<id>.mcp.exclude` (`[]`). See [Suppressing a host MCP server](commands.md#suppressing-a-host-mcp-server).
- `projects.<id>.snapshots.enabled` (`true`): `false` stops snapshot requests (pane and Claude hook) and the `requireFinal` gate; CLI/HTTP writes stay usable; an explicit `requireFinal: true` beside it fails config load naming both keys. Off: `snapshots: {enabled: false}`. `projects.<id>.snapshots.maxBytes` (`32768`, positive integer, max `131072`): bytes per work snapshot. `projects.<id>.snapshots.requireFinal` (`false`): agent `complete`/`self-destruct` need a `--final` snapshot, agent self-`handoff` of a running source any snapshot, newer than the last ToDo change, else `409 work_snapshot_required`; humans exempt. `projects.<id>.snapshots.freshnessMinutes` (`30`, positive integer): snapshot age that triggers a request, see [snapshots](snapshots.md). [snapshot](commands.md#todo-snapshot); `v2/src/snapshots.ts`.
- `projects.<id>.closeout.enabled` (`true`): `false` skips the `complete` archive. `projects.<id>.closeout.include` (`["work:**","artifacts:**"]`): `<root>:<glob>`, root `artifacts`, `work` (`.spur-work`) or `workspace` (own worktree; none for `worktree: false`); relative glob, no `..`; symlinks never copied; dot names only when a pattern names them; walk stops at 20000 entries, noted in manifest `error`. Under the shared walk and byte limits, `node_modules` trees matched only by broad globs come after ordinary files and matches explicitly naming `node_modules`. Copy order within each group follows include order, then path. Agent-history captures excluded by default: copies of transcripts the agent keeps in its own home, they would dominate the archive; an include pattern naming `artifacts:agent-history-*` re-adds the session's own captures, `artifacts:**` does not. `projects.<id>.closeout.maxBytes` (`52428800`, positive integer): copied bytes per archive; files past it listed in `skipped` with size. Files copy only where the opened file's path can be verified (Linux); elsewhere they are listed as skipped `unverified`. `projects.<id>.closeout.retentionDays` (unset: kept forever; positive integer): deletes each version's files that many days after its own completion, keeps manifests. Failure: manifest `error` and `session.closeout_archive.failed`, never blocks `complete`; every `complete`, a reopened session's included, writes a new numbered version and keeps the earlier ones. [closeout](commands.md#todo-snapshot); `v2/src/closeout-archive.ts`.
- `projects.<id>.symlinks` (`[]`), `.branchNaming.regex`, `.spawn.steps` (isolated daemon config drops it: [Dev stand](commands.md#sidecars)), `.codexArgs`.
- `projects.<id>.defaultModels`: per-agent launch defaults ([Spur project pins](../spur.yaml), agent fallbacks in `v2/src/agents/`).
- Explicit spawn branch (web UI field, `spur spawn --branch`, `POST /sessions/background` `branch`, `projects.<id>.triggers.<id>.spawn.branch`): a `.branchNaming.regex` match stays verbatim; else characters and sequences `git check-ref-format --branch` rejects become `-` or drop, case and git-legal characters kept, regex checked on the result; empty result = branch omitted; `v2/src/branch-name.ts`.
- `projects.<id>.reasoningEffort.{claude,codex,cursor,opencode}`: live launch defaults; explicit session override wins; omitted uses native default; OpenCode permits only selected variant for that model until effort changes or is removed; provider/model constraints in `v2/src/session-service.ts`, YAML validation in `v2/src/config.ts`.
- `projects.<id>.preflight`/`.preflight.prompt`: branch or `NO_PROJECT_RULES`; quota refusal leaves preview blank and derives a spawn branch, preferring `branchNaming` matches (`v2/src/session-service.ts`). Preview and retry usage persists in batches: 30-day expiry, one spawn claim.
- `projects.<id>.modes.<name>.{skill,default}`. See [Modes](#modes).
- `projects.<id>.sources.<sourceId>.type` (required, `cron|script|github|github-ci|gitlab|jira|sentry|service|telegram|webhook`), `.runOnStart` (`false`, unsupported by jira and webhook), `.schedule` (`cron`), `.intervalMs` (`60000` github/jira, `2000` service), `.query` (github/jira), `.draft` (`false`, github, poll drafts only), `.emitExisting` (`false`), `.maxResults` (`100`, jira, clamped), `.adaptivePoll.{slowIntervalMs,activeGraceMs 600000}`, `.maxReviewBatchTargets`, `.pollDisabledRecheckMs` (`86400000`, github), `.ignoreChecks` (`[]`, github, exact case-sensitive check-run/status-context names dropped from `ci_failed`, e.g. `approvals`, not the workflow name), `.service`, `.tailLines` (`200`), `.rules.<ruleId>.{match,clear,cooldownMs 60000}`, `.token`, `.baseUrl`, `.email` (jira, `${VAR}`-resolvable), `.allowedUsers`, `.allowedChats` (telegram, integer array or `${VAR}` comma-separated list), `.chatId` (telegram, canonical forum destination when `<0`; see [Telegram binding](#telegram-binding); must be in `allowedChats` when set), `.autoSpawn.{enabled true,project spur-shepherd,agent opencode,model,selfDestruct}`; an unresolved env reference (`${VAR}` or a bare UPPERCASE name) in telegram `.token`/`.chatId`/`.allowedUsers`/`.allowedChats` disables the source with a stderr warning and skips its triggers, resolved invalid values reject. Full per-type shape: `v2/src/config.ts`, event names: [Events](#events).
- Footer Cron editor: save writes YAML and reloads automation; enabled sources run their configured `runOnStart`; `v2/src/cron-job-editor.ts`, `v2/src/server.ts`.
- Cron source `projects.<id>.sources.<sourceId>.enabled` (boolean, `true`): `false` pauses scheduled and `runOnStart` ticks for all bound triggers; edit via Footer Cron; `v2/src/event-sources/index.ts`.
- `projects.<id>.sources.<sourceId>` with `type: script`: `command` argv, `schedule` cron, `timeoutMs` (`60000`), `env`, `emitExisting`/`runOnStart` (`false`); stdout items, limits, replay contract and `script:item.new` spawn event: `v2/src/event-sources/script.ts`, validation: `v2/src/config.ts`, process/environment: `v2/src/event-sources/script-process.ts`.
- `projects.<id>.sources.<sourceId>.selfMarker` (github, optional): nonempty `{session}` template overrides terminal session-footer attribution for comments, approvals and current change requests; custom matching and retained ignored feedback: `v2/src/config.ts`, `v2/src/review-providers/github.ts`.
- `projects.<id>.sources.<sourceId>.signPosts` (`false`, github): requires `selfMarker` with no line break, leading `>` or backtick, equal to every other github `selfMarker` in the project; adds a `GitHub posts:` block to session launch prompts project-wide. `v2/src/config.ts`, `v2/src/session-service.ts`.
- Webhook `.host` (IP literal, `127.0.0.1`; no hostname or zone id), `.port` (required integer `1..65535`; same-port bind cannot overlap another webhook, server, or UI bind; a server hostname overlaps every webhook host), `.path` (required exact path, 1..2048 visible ASCII bytes; one leading `/`; no query, fragment, whitespace, or control byte), `.secret` (required 16..512 visible ASCII bytes; `${VAR}`-resolvable).
- `projects.<id>.triggers.<triggerId>.{source,event,spawn|send}`.
- `projects.<id>.triggers.<triggerId>.labels` (optional nonempty list of label names, case-insensitive): send triggers on `github:label_added`/`github:label_removed` only; delivers only listed labels, omitted = all; `v2/src/config.ts`, `v2/src/send-batches.ts`.
- `spawn[].{prompt,steps,agent,model,reasoningEffort,mode,selfDestruct,branch,overrides.worktree,overrides.defaultBranch,restrictWrites}`, `spawn.allowedTriggers` (spawn level; project trigger IDs; omitted = all sends, `[]` = none; retained sessions use matching spawn rule at startup and successful reload, captured list if unmatched), `spawnDeskGroup`: `model` requires `agent` in the same block, overrides `defaultModels`; effort overrides project default; `v2/src/config.ts`, `v2/src/trigger-permissions.ts`; see [Desk groups](#desk-groups), [selfDestruct](#selfdestruct-steps).
- `spawn.autoClose` (optional boolean): work-item session closure policy; deprecated `autoComplete` alias accepted indefinitely, equal aliases accepted, opposite aliases rejected; types, supported events, multi-block/desk guards: `v2/src/config.ts`; current/retained opt-in and age gate: `v2/src/triggers.ts`; compatible registry output: `v2/src/metadata.ts`; manual spawn [selfDestruct](#selfdestruct-steps) remains separate.
- `send.{interrupt false, prompt}`. `false` opens a send window (default 30s, `SPUR_IDLE_WAIT_BEFORE_FLUSH_MS`; `telegram:message` batches use 2s, never above the env value), counted from the agent's last activity.
- `projects.<id>.backlog.<backlogId>.{source,query,intervalMs 60000,runOnStart false,hideLinkedTasksAfterClose false}`; `hideLinkedTasksAfterClose` hides issues linked to retained launched sessions including closed sessions; `.spawn` is ignored, use a `jira:work_item.new` trigger for legacy launch; `v2/src/session-service.ts`.
- `projects.<id>.sources.<sourceId>.taskIntake` (Jira, `false`): requires `query`, optional `maxResults` takes a positive integer; imports first-page matches into T6 from the first poll and excludes legacy triggers; `v2/src/event-sources/jira.ts`.
- `projects.<id>.linearBacklog.{token,organizationId,teamId,trackerProjectId,stateIds}` (all required; absent = Linear off): `v2/src/config.ts`.
- Launch UI (spawn, respawn, handoff, desk spawn): agent/model-supported Reasoning choices; Default inherits live project effort; same-agent respawn/handoff carries current effort until Default clears it; [API](daemon-api.md).

## Admission control

Spawn waits automatically for memory-guard or live-session-cap recovery; `v2/src/session-service.ts`.
Accepted background and resource-queued HTTP spawns retain session id, launch intent, messages, attachments, and selected account across daemon restart; `v2/src/session-service.ts`, `v2/src/metadata.ts`.
Recovery adopts confirmed existing runtime; uncertain runtime or startup delivery holds and rechecks automatically; `v2/src/session-service.ts`.
OpenCode recovery without a persisted native session id stays `session.spawn.recovery_held`; history and prompt acknowledgment cannot supply ownership; `v2/src/session-service.ts`.

Restore and wake reject memory-guard or cap denial (`429`); `v2/src/session-service.ts`.
Limits: `v2/src/config.ts`; reports: [`GET /headroom`](daemon-api.md), [`spur doctor`](commands.md#doctor).
`stopReason: "runtime_lost"`: confirmed runtime loss becomes restorable `stopped`, retains error evidence, releases capacity; unknown probes retain capacity (`v2/src/session-service.ts`).

The shed's session stop writes `status: "stopped"`, `stopReason: "memory_shed"`. Queued trigger batches for such a session are held, not dropped, and its wake passes the admission gate.
Memory guard floors (`enforceFloors`) also defer spawn and deny restore or wake while the daemon cgroup's `memory.max` headroom is within the shed's emergency threshold, or its release band while the shed is latched. Unreadable cgroup or unlimited `memory.max` adds no denial.
Events: `daemon.memory.shed`(`.failed`), `session.admission.denied`, `session.admission.memory_guard`, `session.spawn.recovery_held`, `daemon.memory.unbounded`, `daemon.memory.hold.engaged`(`.cleared`/`.failed`), `trigger.send.suppressed_memory_guard`.

## Artifact retention

Prunes `agent-history-*.jsonl` per [desk group](#desk-groups) workspace (never worktrees/records — that's [`spur gc`](commands.md#gc)). Only agent-written, non-user files evictable. Order: `v2/src/artifact-retention.ts`.
Per-task retention is independent of host artifact retention, see [task commands](commands.md#task).

## Sidecar reaping

`sidecarGc` kills idle/unowned non-MCP project sidecars (never a built-in MCP one). Shared per [desk group](#desk-groups). Reap/keep rule order: `v2/src/sidecars/policy.ts`, `v2/src/sidecars/reap.ts`. Events: `session.sidecar.reaped`, `session.sidecar.age_warning`, `session.sidecar.stop_command`.

The same pass also runs a detect-only step over one shared process-table snapshot: an orphaned process tree under a worktree (an unclaimed pgid the sweep predicate would call leaked) logs `session.sidecar.orphan_detected` with `rootPid`, `pgid`, `treeRssKb`, `ageSeconds`, `worktreePath`, `sidecarName`, and `reapable`. This step never signals or kills anything, and runs even when `sidecarGc.enabled` is `false` — that flag governs killing only, not detection.

## Disk budget

`diskBudget` gates a daemon warn sweep over Spur disk usage from `<dataDir>/disk-budget.json`, written only by [`spur disk`](commands.md#disk) — cron it for fresh data. `spur disk`/`spur disk-gc` are daemon-free, work regardless of `enabled`. Emits `host.disk.budget_exceeded` at most once per `intervalMinutes` while over `warnAttributableGb`.

## Stale mode

`staleAfterMinutes` (default `720`) parks an idle session: `status: "stopped"`, `stopReason: "stale_timeout"`, state `stale`; `0` disables. Wake: any system message, through the [admission gate](#admission-control). Mechanics: `v2/src/session-service.ts`.

## PR alert ownership

- Native spawn `prAlertOwner` (default `false`): exclusive workspace CI/conflict/out-of-date recipient; eligibility, lifecycle and permissions: `v2/src/pr-alert-owner.ts`, `v2/src/session-service.ts`; [spawn API](daemon-api.md#session-routes).

## Automatic reminders

Waiting automation: ToDo and pane snapshot reminders share 3 attempts per task revision, 60 s or more apart. Reserve 1 attempt for a status clarification. When no reminder remains eligible and Waiting lacks an outcome, log `session.todo.nudge_exhausted` and notify the desktop once, except during external-only holds — `v2/src/session-service.ts`.
Held ToDo wait (`spur todo hold --wait-pr|--wait-session`): one wake per hold when the PR merges or closes (checked every 5 min per PR, within GitHub budget) or the session is completed, killed, archived, gone or user-stopped, following handoffs; daemon parks and errors do not count. Failed wake send: 3 attempts, 10+ minutes apart. Hold without target: reminder every 4 h to a running holder, 3 per item, kept across resume and re-hold. Events `session.todo.wait_wake_sent|wait_wake_skipped|wait_wake_failed|wait_check_failed` — `v2/src/todo-wait.ts`.
Claude server-error continuation: 3 attempts, 30+ minutes apart. Pending automatic GitHub/Jira sends: 8 attempts per unchanged item. `ci_failed` pings once per head commit and failing check name, a re-run of the same check on that commit does not ping again, a new head commit does; no reminder loop. `merge_conflict` pings at most once per head+base pair. `out_of_date` pings once per head commit while the PR is behind its base without a conflict; a base move alone does not re-ping. Failing CI, a conflict, or an out-of-date branch present at a PR's first observation pings once; legacy/unclaimed persisted snapshots do not replay it. Explicit owner-return recheck: `v2/src/event-sources/github.ts`.

Snapshot requests: [snapshots](snapshots.md).

`session.todo.resume_wake_failed`: wake failed after a human resumed a held ToDo item; the item stays open. `v2/src/session-service.ts`.

`trigger.permissions.updated` records changed effective send permissions per session at startup and successful reload. `trigger.send.blocked_notice` records denied sends for the unique GitHub PR owner and queues a warning for a running owner; closeout recipients still receive one notice per trigger, with Telegram if bound — `v2/src/session-service.ts`.

A session bound to a PR GitHub reports as nonexistent stops signal polling after one attempt, logs `source.poll.disabled` once (`warn`), and persists the disable per source under `<dataDir>/source-state/github-poll-disabled/<projectId>/<sourceId>.json` across source reload and daemon restart. Clear via rebind away from that PR, [`spur source poll-enable`](commands.md#source), or `spur restore`/`spur reopen`. Bounded recheck every `pollDisabledRecheckMs` (default 24h); a still-missing PR does not re-emit `source.poll.disabled`. A resolved recheck logs `source.poll.enabled` once.

## Events

`session.launch.reasoning_effort_skipped` (warn): Claude uses default effort when a deferred effort is unverified or unsupported at launch (`v2/src/session-service.ts`).

Cursor input correlation: [send, queue](commands.md#send-queue); retained baseline: [Session routes](daemon-api.md#session-routes).

Sources emit events; triggers `spawn` or `send`. Auto-ping mute modes: [commands.md#auto-ping](commands.md#auto-ping). Until-change mutes need `github` or `gitlab` pings; `telegram` and `service` pings offer `--for` and `--forever` only. `cron`, `github-ci`, `sentry`, `jira`, `script` carry no auto-ping controls at all (spawn-only sources). Retry/backoff and poll-cost mechanics: `v2/src/event-sources/*.ts`.

Trigger spawn retries preserve cap and memory holds and per-block work-item budgets across restarts, let deferred blocks join an accepted desk, and discard pending work when the source type or trigger changes or is removed (`v2/src/triggers.ts`).

- `cron`: `cron:tick`.
- Runtime recovery: `session.runtime.recovery.{attempt,exhausted}`; `v2/src/session-service.ts`.
- `github`: `github:changes_requested`, `ci_failed`, `ci_passed`, `comment`, `merge_conflict`, `out_of_date`, `review_requested`, `label_added`, `label_removed`, `ready_for_review`, `approved`, `merged`, `closed`, `work_item.new` (with `query`). PR URLs seed the native `session.pr` binding; other review URLs go to `slots.links`. `work_item.new` spawn-prompt template: `{{url}} {{number}} {{title}} {{repo}} {{externalId}}`.
- `github:ci_passed`: send triggers only, wakes the PR owner once per head across restarts after required CI turns green from pending or failed with verifiable policy and App attribution — `gh-ci-passed` in `spur.yaml`, `v2/src/review-providers/github.ts`.
- `github:comment`: skips PR issue comments authored by a GitHub App or Actions bot, except a review lane BLOCKED state comment for the current head posted by that lane's `SPUR_REVIEW_APP_CONFIG` App (github.com, repo in `repositories`), delivered as `lane-verdict:<id>` to one head-branch session: the [PR alert owner](#pr-alert-ownership), else the workspace founder or its handoff successor, while its workspace stays bound to that PR; rechecked at delivery, where a lost recipient drops only the verdict (`trigger.send.dropped` reason `lane_verdict_owner_changed`; a recipient lost during delivery and back retries the verdict on its own attempt budget, other items uncharged; budget spent drops the verdict alone with reason `lane_verdict_retry_exhausted`); lane App unavailable: that lane ignored, retried after 10 min, logs `source.review_lanes.unavailable` once per failure streak — `v2/src/review-providers/github.ts`, `v2/src/pr-alert-owner.ts`.
- `github:out_of_date`: session-owned open PR, `mergeStateStatus` `BEHIND`, mergeability known; `merge_conflict` wins — `v2/src/review-providers/github.ts`.
- `github:label_added`, `github:label_removed`: one per PR timeline label event (last 50), label name in the signal, sent to every bound session incl. the owner; open PRs only; first observation of a PR is silent — `v2/src/review-providers/github.ts`, `v2/src/event-sources/github.ts`.
- `github:approved`: per-login signals; initial lifecycle suppression — `v2/src/review-providers/github.ts`, `v2/src/event-sources/github.ts`; Spur project merge workflow — `spur.yaml`.
- `github-ci`: `github-ci:run.completed`.
- `gitlab`: `gitlab:changes_requested`, `ci_failed`, `comment`, `merge_conflict`.
- `jira`: `jira:work_item.new` (with `query`; else connection-only, backs `projects.<id>.backlog`). Template: `{{key}}` plus inherited `{{url}} {{number}} {{title}} {{repo}} {{externalId}}`.
- `script`: `script:item.new`; template contract: `v2/src/event-sources/script.ts`.
- `sentry`: `sentry:issue.new`.
- `service`: `service:<ruleId>`.
- `telegram`: `telegram:message`. Voice-note transcription: [voice.md](voice.md#telegram-voice-notes).
- `webhook`: `webhook:received`; spawn only. `body` is the normalized JSON object string; `receivedAt` is ISO-8601 UTC. Templates: `{{body}}`, `{{receivedAt}}`.

- Webhook request: `POST <path>` with `Authorization: Bearer <secret>` and `Content-Type: application/json`; runtime behavior and limits: `v2/src/event-sources/webhook.ts`.

Other event names (see source file for trigger conditions): `trigger.spawn.suppressed`, `source.poll.disabled`, `source.poll.enabled`, `source.poll_cycle.error`, `source.telegram.{callback_dropped,choice_rejected,notify_failed,allocation_settled}`, `gh.poll_cycle`, `gh.usage`, `gh.poll_budget_paused`, `session.message.{sent,delivery_recovered,delivery_failed,requeued,submit_unconfirmed,queued_ahead,queue_removed,stalled}`, `session.spawn.{orphan_stopped,launch_unconfirmed,launch_submitted}`, `auto-ping.{muted,unmuted,migrated}`, `session.todo.{nudge_failed,nudge_disabled,nudge_exhausted}`, `session.snapshot.request_skipped`, `session.tools.refresh_failed`, `session.{complete,pause,self_destruct,desk_complete,handoff}.{completed,failed}`, `session.rate_limit.cleared`, `session.auth.{switched,rotated,direct,failed,ping_failed}`, `session.wake.{failed,daily_failed,interval_failed,sent,daily_sent,interval_sent,interval_cancelled,daily_cancelled,suppressed}`, `session.wake.token_budget_blocked`, `session.token_budget.exhausted`, `session.token_budget.unenforced`, `session.token_budget.teardown_failed`, `session.attention_monitor.{failed,session_failed,slow}`, `http.request.slow` (one per daemon request whose handler runs over `HTTP_REQUEST_SLOW_MS`; streamed bodies excluded), `session.runtime.{probe_unresponsive,pane_child_fallback}`, `session.agent_process.{pane_pid_unreadable,capture_unavailable,capture_blind,survivors,detached_reaped}`, `session.agent_session_id.{discovered,persist_failed,rotated}`, `session.{handoff,respawn}.startup_attachment_missing`, `session.handoff.{todo_rollback_failed,todo_reconciled,todo_reconcile_failed,auth_account_missing}`, `session.server_error.reactivation_exhausted`, `session.sidecar.{start_noop,start_rejected,launch_reap_skipped,owner_missing,exited}`, `session.project_config.local.failed`, `session.list.{enrich_failed,warm_failed,repair_failed}`, `session.state.history_failed`, `session.submit.{timeout,confirmed,released,failure_dismissed}`, `session.subscription.{delivery_failed,spawn_failed}`, `session.recover.context_unconfirmed`, `session.record.invalid`, `trigger.send.{failed,suppressed,suppressed_admission,suppressed_launch_pending,blocked_notice}`, `session.closeout.taken`, `session.closeout_archive.{failed,expired,unverified}`, `host.disk.low`, `usage.managed_accounts.unavailable`, `daemon.admission.startup`, `daemon.registry.{count,warning,reloaded}`, `daemon.project.checkout_{drift,restored}` ([Config registry](#config-registry)), `daemon.auto_update.{started,failed,retry,skipped,suppressed,paused,config_invalid,disarm_failed}`, `daemon.deploy_switch.{started,rejected}`, `cli.update.{started,rolled_back,abandoned}`, `task.{created,updated,status_changed,statuses_changed}` (`task.created` also fires for spawn and legacy-session tasks; ON DONE `task.status_changed` carries `cause: "on_done"`, `agentId`, `sessionId`, `runId`), `task.agent.{saved,deleted}`, `task.run.{started,on_done_skipped}` (`v2/src/task-agents.ts`), `session.task.bind_failed` (read, launch or daemon-start backfill; `v2/src/session-tasks.ts`), `session.task.hold_check_failed` (warn; task worktree index failed to load, writer check skipped and teardown keeps the worktree, or a known task worktree's status read failed and teardown keeps it; `v2/src/session-tasks.ts`), `task.todo.torn_tail_truncated` (warn; a task ledger append cut an unacknowledged partial line; `v2/src/todo.ts`).

Task journal append warning: `task.journal.append_failed` (`v2/src/session-tasks.ts`).

## Page metadata

`page.yaml` `title` (1..120 printable chars), `icon` (optional local PNG, 1 MiB, square 1..4096px), `agent.runtime` (`claude` default, `codex`, `cursor`, `opencode`), optional `agent.model` and `source.path` (absolute printable daemon-local HTML/folder path): `v2/src/pages.ts`, `packages/web/src/lib/page-metadata.ts`; [pages.md](pages.md).

## Auto update

`autoUpdate` (instance only, default `false`): self-updates once npm publishes a newer version. Toggle: web `Auto` checkbox or `~/.spur/config.yaml`. Retry against running version, disarm, `failureKind` values, ledger (`<dataDir>/update-ledger.jsonl`): `v2/src/auto-update.ts`.

## Restore after reboot

`projects.<id>.restoreAfterReboot` (default `false`) restores reboot-killed sessions and `autoStart` sidecars on boot (reboot-interrupted only). Passes the [admission gate](#admission-control): `session.reboot.restore.failed`/`.aborted`.
