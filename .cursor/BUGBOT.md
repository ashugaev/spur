SPUR BUGBOT REVIEW SCOPE

PROJECT
  Spur: TypeScript monorepo, local daemon plus CLI, optional Next.js UI in packages/web/ proxying to the daemon HTTP API.

STACK
  TypeScript strict, ESM with .js import extensions.
  Node.js 20+, node: prefix for builtins.
  pnpm workspaces.
  Next.js 15 App Router for the web UI.
  Commander.js for the CLI.
  vitest for tests.

REVIEW FOCUS
  Optimistic UI: enforce AGENTS.md optimistic-mutation rules; flag missing immediate shared-view feedback, duplicate/stale-event fences, reconciliation, rollback/error, UNKNOWN no-replay or concrete exception.
  Scope: start on available diff; inspect changed code/direct callers. Never inspect/query/wait for CI. Run only named affected-module test files, plus required named checks from AGENTS.md ALWAYS-ON RULES; GitHub CI owns full suites/build/typecheck/lint/e2e. Require live/browser rows only for actual runtime/UI-flow changes.
  Security: command injection (shell/tmux/git commands), unsanitized user input in API routes, GraphQL injection.
  Shell execution: execFile over exec. Flag exec or string-concatenated shell commands.
  Type safety: flag as unknown as T casts and unguarded JSON.parse.
  Resource leaks: uncleared intervals/timeouts, uncleaned event listeners, missing cancel() on streams.
  ESM compliance: .js extension on local imports, node: prefix on builtins.
  State detection order: session state and rate-limit detection reads structured agent sources first (transcript/rollout JSONL, status files); tmux pane scan is fallback only. Flag tmux-first detection.
  Config docs: flag config or interface changes that skip docs/configuration.md, docs/commands.md, docs/daemon-api.md, or the spur SKILL.md mirrors.
  Source-gated decisions: flag ask, answer or approve flow requiring one source (Telegram, Slack, web UI, CLI) or source-specific answer semantics; every source goes through one daemon path.
  Hardcoded model versions: flag a pinned model version literal in source. A per-agent default must be a version-free alias in the one per-agent default map; pins live in config.
  Docs drift (docs skill rules): new user-facing functionality shipped undocumented, content duplicated instead of linked, or docs over-explaining what a mid dev or agent already knows.
  Operator environment leak: flag an IP address, operator or internal hostname, VM or machine name, OS username, internal URL or port, token, absolute home path, personal skill or agent name, or an unrelated project or repo name in committed files, PR text, or review comments. Public hostnames already in docs (github.com and the like) are fine.

IGNORE
  scripts/ — bash deploy and sidecar helpers, outside the TypeScript codebase.
