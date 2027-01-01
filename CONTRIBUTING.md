# Contributing

This repo accepts changes in three places only:

- `v2/` for Spur behavior
- `packages/web/` for the optional UI over Spur's API
- root docs/scripts/workflows that support those two surfaces

## Setup

```bash
bash scripts/setup.sh
```

Bootstrap details live in [SETUP.md](SETUP.md).

Run from source without a global install: `node v2/dist/cli.js <cmd>` after `pnpm --dir v2 build`. `pnpm --dir v2 build` never touches a daemon by default. Set `SPUR_BUILD_RESTART=1` to opt a build into restarting the daemon at the resolved instance config — it still refuses and exits 0 when that config is the host default path (a maintainer reloads that daemon with `spur daemon restart` instead).

For a throwaway verification daemon instead of pointing `--config` at an ad hoc path with prod-shaped `port`/`dataDir`, use `scripts/spur-isolated-daemon.sh`. Its account pool starts empty; `SPUR_ISOLATED_AUTH=host` leases Codex accounts from the host daemon pool instead ([configuration](docs/configuration.md#field-reference)). `isolated-daemon` and `isolated-ui` project sidecars start an isolated Spur daemon and the web UI against it; new isolated worktrees inherit the current `spur.yaml`, agent instructions, and `.env` via the config overlay plus symlinks, and `isolated-ui` uses its own Next `distDir` so its cache stays isolated from normal `packages/web` runs. Session tool wrappers, including `spur-isolated`, are documented in [commands.md](docs/commands.md#session-tools-and-environment).

First start of either sidecar in a fresh worktree pays a full cold `pnpm install --frozen-lockfile`: it replaces the worktree's symlinked `node_modules` trees with a real install.

Start `isolated` for the voice-capable dev stand; stop existing standalone UI/daemon first. Restart through combined stop/start; standalone entries remain available in [Sidecars](docs/commands.md#sidecars). Seed dedicated TEST credentials once per repository through its private fixture; later starts attach without cloning or connecting another project. Voice needs a configured provider; [current-generation readiness](docs/commands.md#session-tools-and-environment).

`packages/web` Playwright runs start Next themselves, in CI and locally alike, through the `webServer` block in `packages/web/playwright.config.ts`. It targets an isolated daemon URL, config, tmux socket, and UI port allocated by `packages/web/tests/harness/daemon-target.ts` — free loopback ports, nothing listening on the daemon one. `src/lib/spur-daemon.ts` carries no daemon-URL default: an `SPUR_DAEMON_URL` the harness failed to apply throws instead of resolving `127.0.0.1:4310`. Run needs `pnpm --dir packages/web build` first: `next start` serves the built app.

Setting `PLAYWRIGHT_BASE_URL`, or running inside a Spur session with an `isolated-ui` sidecar, switches to the external-server path: that URL is used as is and no Next is started. Under `CI` only `PLAYWRIGHT_BASE_URL` switches it — a runner that carries `SPUR_SESSION` from a co-hosted Spur fleet still gets the harness.

Specs import `test`, `expect`, and `devices` from `./fixtures.js`, never `playwright/test` — ESLint enforces it, type-only imports excepted. The extended `test` aborts and records any `/api` request no spec mocked, then fails the test at teardown; app-shell routes (`runtime/*`, `tags`, `todo`, `conversation`, ...) carry neutral defaults a spec can override.

Preview `landing/` with live reload: `"$SPUR_SESSION_TOOL_DIR/spur-sidecar" --name landing`. Read its reserved URL through [Sidecars](docs/commands.md#sidecars); configuration: `spur.yaml`, launcher: `scripts/spur-landing.sh`.

Set the published origin with `node scripts/landing-set-origin.mjs https://<host>`; updates canonical, Open Graph, JSON-LD, `robots.txt` and `sitemap.xml` together.

Manual footer screenshots: set `FOOTER_CAPTURE=1` and `SPUR_SESSION_ARTIFACTS_DIR` with `renderer.json` per [capture spec](packages/web/tests/footer.capture.spec.ts). Normal discovery skips captures; explicit capture rejects missing or invalid receipts.

## PR Checks

Before opening or updating a PR, build touched packages and run targeted quick local checks when needed.

[GitHub CI](.github/workflows/ci.yml) runs full quality, Playwright E2E, runtime integration and real-agent smoke suites. Consume automatic result notifications; never rerun full suites locally.

Tests allocate temp dirs under `TMPDIR` only, never under `~/.spur`. If an
older revision left fixture dirs behind, list/remove them with
`bash scripts/clean-test-temp-dirs.sh` (dry-run by default, `--delete` to remove).

## Repo Rules

- `v2/` is the source of truth for runtime behavior.
- `packages/web/` must stay a thin UI over Spur's daemon API.
- Spur serves as a headless backend for custom UIs; preserve API compatibility and version breaking API changes through semantic-release.
- Prefer deleting stale paths over keeping compatibility shims.
- Keep `AGENTS.md` and `CLAUDE.md` in sync.
- Keep mirrored files under `.agents/` and `.claude/` in sync.

## CLI design

- Human-first output by default; structured commands expose `--json`.
- Single theme object (`v2/src/cli-view.ts`): brand accent `#f04c4c` (ids, tiny loading frames), brand mark `𖤓` (help headers, section headers, spinner). State dot: green `working`, yellow `waiting`/`needs_input`/`rate_limited`, accent-red `error`, gray everything else. `needs_input` renders as a bold yellow `!`, not a dot.
- Visual primitives: accent, bold, dim, whitespace. No box drawing, no rainbow status, no decorative state aliases.
- `@clack/prompts` only for transient UI (spinner, cancel, log, text); data rendering stays custom and flat — `list` is the reference renderer.
- `list` in the TTY live selector renders a dim column header (`id state project agent branch`) plus one padded row per session and a details pane for the selected session. Non-TTY prints a two-line card per session (primary row, dim secondary line), no header. Keys live in [docs/commands.md](docs/commands.md).
- `list` is the only session UI. TTY opens the live selector; non-TTY prints a one-shot summary.
- Never silently retarget keys after refresh — if the selected id disappears, require explicit reselection.
- Empty states: one sentence plus one dim next-step hint.
- Animation: at most a one-line transient spinner during waits, cleared before final output.

## Change Shape

- Keep PRs focused.
- Add or update tests when behavior changes.
- Update docs only where they remain the single source of truth.
- Use conventional commits (see `AGENTS.md` commit rules). Merges to `main` drive `@shugaev/spur` version via semantic-release.
