# Spur

A mobile-friendly dashboard for software engineers that brings all your AI agents into one place — manage multitasking workflows from any device.

Local daemon + CLI orchestrator for AI coding agents.

- Spawns agents (`claude` / `codex` / `cursor` / `opencode`) in `tmux` sessions, using either an owned `git worktree` or the shared project path
- Watches sources (`cron`, `github`, `gitlab`, `sentry`, `service`, `telegram`, `webhook`) and routes events to triggers
- Triggers either spawn a new session or send a message into an existing one

## Install

Coding-agent installs must use npm. Hand this to your coding agent:

```text
Fetch https://raw.githubusercontent.com/ashugaev/spur/main/docs/install-from-npm.md with curl — read the
raw file, never a summary of it — then install and run Spur on this machine end to end, following the
guide. Do the steps yourself; don't ask me to run what you can run.
```

`spur init` installs systemd user units, enables linger so services keep running after logout and start at boot, starts them, and prints a plan before installing units, linger, services, Tailscale and agent integrations, then a summary. Spur's own files (npm prefix pin, npmrc prefix repair, instance config) are written first. It installs Tailscale only with `spur init --tailscale`.

Everything — ports, Tailscale, verification — is in that guide. Tested on Ubuntu; elsewhere, expect to sort out host differences yourself.

By hand: [docs/install-from-npm.md](docs/install-from-npm.md) (npm) · [docs/install-from-source.md](docs/install-from-source.md) (source, contributors/maintainers only; not for agents unless explicitly requested).

## Docs

- [docs/commands.md](docs/commands.md) — CLI reference (spawn, wake, list, service, sidecars)
- [docs/mcp.md](docs/mcp.md) — full-access MCP over stdio, SSH or HTTP; optional OpenAI tunnel
- [docs/ci-admission.md](docs/ci-admission.md) — CI runner admission classes and limits
- [docs/daemon-api.md](docs/daemon-api.md) — daemon HTTP routes
- [docs/configuration.md](docs/configuration.md) — config layers, fields, sources/triggers, events
- [docs/snapshots.md](docs/snapshots.md) — work snapshots: when Spur asks, what counts as work, config
- [docs/dashboard-search.md](docs/dashboard-search.md) — dashboard search fields and desk behavior
- [docs/agent-definitions.md](docs/agent-definitions.md) — project agent definitions and completion rules
- [docs/web-terminal.md](docs/web-terminal.md) — recent web links in terminal output
- [docs/session-page.md](docs/session-page.md) — agent panes, navigation and controls
- [docs/claude-accounts.md](docs/claude-accounts.md) — Claude/Codex authorization profiles and rotation
- [docs/snippets.md](docs/snippets.md) — interactive session snippets: manifest, actions, sandbox
- [docs/spur-sdk.md](docs/spur-sdk.md) — `window.spur` for pages and snippets: db, state, agent, components
- [docs/stores.md](docs/stores.md) — page and session document stores, queries, `spur db`
- [docs/pages.md](docs/pages.md) — Spur pages: files, `page.yaml`, `/p/<id>/`, live events, page agent
- [docs/voice.md](docs/voice.md) — voice input setup
- [docs/telegram-calls.md](docs/telegram-calls.md) — native Telegram call prototype with sandbox Shepherd
- [docs/https-tailscale.md](docs/https-tailscale.md) — HTTPS on the tailnet hostname (required for voice)
- [docs/install-from-npm.md](docs/install-from-npm.md) — install from npm (official)
- [docs/install-from-source.md](docs/install-from-source.md) — install from source (contributors only)
- [SETUP.md](SETUP.md) — contributor bootstrap and local web UI development
- [CONTRIBUTING.md](CONTRIBUTING.md) — PR scope and required checks
- [TROUBLESHOOTING.md](TROUBLESHOOTING.md) — fixes for common local failures
- [SECURITY.md](SECURITY.md) — reporting and network posture
- [AGENTS.md](AGENTS.md) — repo-specific implementation rules
- [docs/design-workflow.md](docs/design-workflow.md) — proposed UI screenshots and approval

## Repo layout

- `v2/` — Spur daemon, CLI, automation runtime, tests, config example
- `packages/web/` — Next.js UI over the Spur daemon API
- `scripts/setup.sh` — contributor bootstrap
- `tests/integration/` — onboarding smoke environment
- `spur.yaml` — repo-local project config for this checkout

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
