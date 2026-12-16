#!/usr/bin/env bash
set -euo pipefail

SCRIPT_PATH="$(realpath "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_PATH")"
REPO_ROOT="$(realpath "$SCRIPT_DIR/..")"
# shellcheck source=./spur-sidecar-common.sh
source "$SCRIPT_DIR/spur-sidecar-common.sh"

# Runs first, before CONFIG_DIR's mktemp below: an engines hard-exit here
# leaks nothing, since the cleanup trap that removes CONFIG_DIR isn't
# registered until after this point. Also fixes both sidecars' probes onto
# one node binary — see ensure_workspace_deps below, and the invariant this
# guards in scripts/spur-sidecar-common.sh.
ensure_node_ready
NODE_BIN="$(command -v node)"

ISOLATED_TELEGRAM="${SPUR_ISOLATED_TELEGRAM-test}"
case "$ISOLATED_TELEGRAM" in
  test|off) ;;
  *) echo "SPUR_ISOLATED_TELEGRAM must be test or off" >&2; exit 1 ;;
esac

ISOLATED_AUTH="${SPUR_ISOLATED_AUTH-local}"
case "$ISOLATED_AUTH" in
  local|host) ;;
  *) echo "SPUR_ISOLATED_AUTH must be local or host" >&2; exit 1 ;;
esac

TOOL_DIR="${SPUR_SESSION_TOOL_DIR:?SPUR_SESSION_TOOL_DIR not set}"
: "${SPUR_PROJECT:?SPUR_PROJECT not set}"
case "${SPUR_ISOLATED_WITHOUT_TELEGRAM:-0}" in
  0|1) ;;
  *) echo "SPUR_ISOLATED_WITHOUT_TELEGRAM must be 0 or 1" >&2; exit 1 ;;
esac

PORT_START=${SPUR_SIDECAR_DAEMON_PORT_START:-4320}
PORT_END=${SPUR_SIDECAR_DAEMON_PORT_END:-4399}
AGENT_PORT=$(resolve_sidecar_port "SPUR_RESERVED_PORT_DAEMON" "$PORT_START" "$PORT_END")
PROJECT_CONFIG_PATH="${SPUR_PROJECT_CONFIG_PATH:-$(realpath "$SCRIPT_DIR/../spur.yaml")}"
USER_CONFIG_PATH="${SPUR_USER_CONFIG_PATH:-${SPUR_CONFIG:-$HOME/.spur/config.yaml}}"
CURRENT_WORKTREE="$REPO_ROOT"
V2_DIR="$REPO_ROOT/v2"

CONFIG_DIR=$(mktemp -d "${TMPDIR:-/tmp}/spur-isolated-daemon.XXXXXX")
SHARED_CLEANUP_OWNED=0
RUNTIME_FILE=""
RUNTIME_TMP_FILE=""
ISOLATED_WRAPPER=""
cleanup() {
  if [[ "$SHARED_CLEANUP_OWNED" -eq 1 ]]; then
    rm -f "$RUNTIME_FILE" "$RUNTIME_TMP_FILE" "$ISOLATED_WRAPPER"
  fi
  rm -rf "$CONFIG_DIR"
}
trap cleanup EXIT

"$NODE_BIN" "$V2_DIR/bin/isolated-daemon-owner.mjs" preflight "$(realpath "$CONFIG_DIR")/owner.sock"

# Reclaims stale spur-isolated-daemon.* dirs this same script leaks on every
# successful start (the trailing `exec` at the bottom of this file replaces
# the shell, so the EXIT `cleanup` trap never runs on that path — see
# spur#811). Fail-safe throughout: any gate that cannot be evaluated prunes
# nothing, and only a nonzero `ps` exit aborts the whole pass. Never touches
# $ISOLATED_WRAPPER (lives in $TOOL_DIR, outside ${TMPDIR:-/tmp}) or
# $CONFIG_DIR itself.
prune_stale_config_dirs() {
  local tmp_root ps_output own_pids pid cwd dir matched candidate_cwd has_candidates=0

  tmp_root="${TMPDIR:-/tmp}"
  local -a candidate_find_args=(
    "$tmp_root" -maxdepth 1 -type d -name 'spur-isolated-daemon.*' -mmin +60 -print0
  )

  # GATE C: refuses to prune a dir whose worktrees/<project>/<session> holds
  # unsaved or unevaluable work — uncommitted changes, unpushed commits,
  # non-repo content, or a git/find call that failed outright. Semantics
  # mirror workspace.ts's hasUncommittedChanges/hasUnpushedCommits, without
  # `:(exclude)` pathspecs: bash has no access to project.symlinks here (the
  # project config is written only after this prune runs, at
  # $PROJECT_CONFIG_RUNTIME_PATH below) — bounded and one-directional, since
  # `git status --short` never lists a gitignored path, so this only ever
  # keeps a dir it could have safely removed, never removes one it should
  # have kept. Every unevaluable path returns 0 (keep) — GATE A/B's own
  # `mmin +60` floor is not a protection on its own (a dir's mtime freezes
  # at its `mktemp -d` above; work inside it bumps `worktrees/`, not `$dir`),
  # so this is what makes that floor survivable.
  dir_has_unsaved_work() { # returns 0 = keep the dir
    local root="$1/worktrees" wt status entries upstream list_file
    [[ -d "$root" ]] || return 1
    [[ -r "$root" && -x "$root" ]] || return 0 # unreadable root -> keep
    # `done < <(find ...) || return 0` does NOT work here: bash gives that
    # construct the exit status of the LOOP BODY (or 0 on zero iterations),
    # never the process substitution's — a failing `find` (e.g. an
    # unreadable worktrees/<project> subdir) would silently yield `found=()`
    # and fall through to "no unsaved work found", pruning a dir GATE C was
    # supposed to keep. Capture find's own exit status directly by writing
    # to a real file first, never through a pipe or process substitution.
    list_file="$(mktemp "${tmp_root}/spur-prune-find.XXXXXX" 2>/dev/null)" || return 0
    if ! find "$root" -mindepth 2 -maxdepth 2 -type d -print0 2>/dev/null >"$list_file"; then
      rm -f "$list_file"
      return 0 # find failed -> keep
    fi
    local -a found=()
    while IFS= read -r -d '' wt; do
      found+=("$wt")
    done <"$list_file"
    rm -f "$list_file"
    for wt in "${found[@]:-}"; do
      [[ -n "$wt" ]] || continue
      if [[ ! -e "$wt/.git" ]]; then
        entries="$(find "$wt" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" || return 0
        [[ -n "$entries" ]] && return 0 # non-repo but non-empty -> keep
        continue
      fi
      status="$(git -C "$wt" status --short 2>/dev/null)" || return 0
      [[ -n "$status" ]] && return 0
      if upstream="$(git -C "$wt" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null)"; then
        git -C "$wt" merge-base --is-ancestor HEAD "$upstream" 2>/dev/null || return 0
      else
        [[ -z "$(git -C "$wt" branch -r --contains HEAD 2>/dev/null)" ]] && return 0
      fi
    done
    return 1
  }

  # Skip host inventory when cleanup has no eligible work. Recheck eligibility
  # after inventory: another process can refresh a stale dir during the scan.
  while IFS= read -r -d '' dir; do
    [[ "$dir" == "$CONFIG_DIR" ]] && continue
    has_candidates=1
    break
  done < <(find "${candidate_find_args[@]}" 2>/dev/null)
  if [[ "$has_candidates" -eq 0 ]]; then
    return 0
  fi

  # GATE A source: a live isolated daemon always names its own CONFIG_DIR in
  # argv (this script's own `exec "$NODE_BIN" "$CLI_PATH" --config
  # "$CONFIG_DIR/config.yaml" ...` below) — a sound liveness proof for that
  # daemon, but not for an agent merely working inside `<dir>/worktrees`,
  # hence GATE B.
  if ! ps_output="$(ps -eo args= 2>/dev/null)"; then
    return 0
  fi

  # GATE B source: own-uid pids' cwds. `-o pid= -u "$(id -u)"` — NEVER `-e`,
  # which overrides `-u` and returns the whole table. An unreadable own-uid
  # /proc/<pid>/cwd SKIPS that one pid and the scan continues; it does NOT
  # abort the prune (a non-dumpable own-uid process, e.g. `(sd-pam)` or a
  # `gpg-agent --supervised`, is permanent on any linger-enabled host and
  # would otherwise make this prune a silent no-op forever).
  if ! own_pids="$(ps -o pid= -u "$(id -u)" 2>/dev/null)"; then
    return 0
  fi
  local -a live_cwds=()
  while IFS= read -r pid; do
    [[ -z "$pid" ]] && continue
    if cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null)"; then
      live_cwds+=("$cwd")
    fi
  done <<<"$own_pids"

  while IFS= read -r -d '' dir; do
    [[ "$dir" == "$CONFIG_DIR" ]] && continue

    # Match in Bash: pipelines can SIGPIPE and large here-strings need temp files.
    if [[ "$ps_output" == *"$dir"* ]]; then
      continue
    fi

    matched=0
    for candidate_cwd in "${live_cwds[@]:-}"; do
      if [[ "$candidate_cwd" == "$dir" || "$candidate_cwd" == "$dir"/* ]]; then
        matched=1
        break
      fi
    done
    if [[ "$matched" -eq 1 ]]; then
      continue
    fi

    dir_has_unsaved_work "$dir" && continue

    # `|| true`: under `set -euo pipefail`, an unremovable candidate (another
    # uid's leftover in sticky /tmp, a partially-unwritable tree) must never
    # abort the whole script — this prune runs before TOOL_DIR is resolved
    # and before `trap cleanup EXIT`, so an abort here would block the
    # isolated daemon from starting at all and leak its own fresh
    # $CONFIG_DIR with no reclaimer.
    rm -rf "$dir" || true
  done < <(
    find "${candidate_find_args[@]}" 2>/dev/null
  )
}
prune_stale_config_dirs

ISOLATED_WRAPPER="$TOOL_DIR/spur-isolated"
RUNTIME_FILE="$TOOL_DIR/isolated-env.sh"
RUNTIME_TMP_FILE="$RUNTIME_FILE.tmp.$$"
PROJECT_CONFIG_RUNTIME_PATH="$CONFIG_DIR/project.yaml"
export SPUR_ISOLATED_CONFIG="$CONFIG_DIR/config.yaml"
export SPUR_ISOLATED_UI_ENDPOINT_FILE="$CONFIG_DIR/ui-endpoint.json"
CLI_PATH="$V2_DIR/dist/cli.js"
WRITE_CONFIG_PATH="$V2_DIR/bin/write-isolated-project-config.mjs"
WRITE_INSTANCE_CONFIG_PATH="$V2_DIR/bin/write-isolated-instance-config.mjs"
CURRENT_BRANCH="$(git -C "$CURRENT_WORKTREE" branch --show-current 2>/dev/null || true)"
REQUIRED_BUILD_OUTPUTS=(
  "$CLI_PATH"
  "$V2_DIR/dist/isolated-instance-config.js"
  "$V2_DIR/dist/isolated-project-config.js"
  "$V2_DIR/dist/isolated-telegram.js"
  "$V2_DIR/dist/isolated-web-endpoint.js"
  "$V2_DIR/dist/isolated-daemon-owner.js"
)
BUILD_INPUT_DIRS=(
  "$V2_DIR/src"
  "$V2_DIR/bin"
)
WRITE_CONFIG_ARGS=(
  --input "$PROJECT_CONFIG_PATH"
  --output "$PROJECT_CONFIG_RUNTIME_PATH"
  --worktree "$CURRENT_WORKTREE"
  --project "${SPUR_PROJECT:?SPUR_PROJECT not set}"
)
if [[ -n "$CURRENT_BRANCH" ]]; then
  WRITE_CONFIG_ARGS+=(--branch "$CURRENT_BRANCH")
fi
if [[ "$ISOLATED_TELEGRAM" == off ]]; then
  WRITE_CONFIG_ARGS+=(--without-telegram)
fi

ensure_v2_build() {
  local oldest_output
  local output
  local stale_input

  for output in "${REQUIRED_BUILD_OUTPUTS[@]}"; do
    if [[ ! -f "$output" ]]; then
      pnpm --dir "$V2_DIR" build
      return 0
    fi
  done

  oldest_output="${REQUIRED_BUILD_OUTPUTS[0]}"
  for output in "${REQUIRED_BUILD_OUTPUTS[@]:1}"; do
    if [[ "$oldest_output" -nt "$output" ]]; then
      oldest_output="$output"
    fi
  done

  stale_input="$(
    find "${BUILD_INPUT_DIRS[@]}" -type f \( -name "*.ts" -o -name "*.mjs" \) \
      -newer "$oldest_output" -print -quit
  )"
  if [[ -n "$stale_input" ]]; then
    pnpm --dir "$V2_DIR" build
  fi
}

# Shared cleanup owns paths only after validated inputs reach this write boundary.
SHARED_CLEANUP_OWNED=1
rm -f "$RUNTIME_FILE" "$RUNTIME_TMP_FILE"

cat > "$CONFIG_DIR/config.yaml" <<YAML
server:
  host: 127.0.0.1
  port: $AGENT_PORT
dataDir: "$CONFIG_DIR/data"
worktreeDir: "$CONFIG_DIR/worktrees"
tmux:
  socketName: "spur-$AGENT_PORT"
YAML

cat > "$ISOLATED_WRAPPER" <<WRAPPER
#!/usr/bin/env bash
set -euo pipefail
arguments=("\$@")
command_index=0
while [[ \$command_index -lt \$# ]]; do
  case "\${arguments[command_index]}" in
    --config) command_index=\$((command_index + 2)) ;;
    --config=*|-h|--help|-V|--version|--) command_index=\$((command_index + 1)) ;;
    *) break ;;
  esac
done
if [[ "\${arguments[command_index]:-}" == daemon ]]; then
  subcommand_index=\$((command_index + 1))
  while [[ \$subcommand_index -lt \$# ]]; do
    case "\${arguments[subcommand_index]}" in
      --config) subcommand_index=\$((subcommand_index + 2)) ;;
      --config=*|-h|--help|--) subcommand_index=\$((subcommand_index + 1)) ;;
      *) break ;;
    esac
  done
  if [[ ( "\${arguments[subcommand_index]:-}" == restart || "\${arguments[subcommand_index]:-}" == stop ) && !( \$command_index -eq 0 && \$subcommand_index -eq 1 ) ]]; then
    echo "Invalid isolated daemon control arguments" >&2
    exit 1
  fi
fi
if [[ "\${1:-}" == daemon && ( "\${2:-}" == restart || "\${2:-}" == stop ) ]]; then
  if [[ \$# -ne 2 && !( \$# -eq 3 && "\${3:-}" == --json ) ]]; then
    echo "Invalid isolated daemon control arguments" >&2
    exit 1
  fi
  exec "$NODE_BIN" "$V2_DIR/bin/isolated-daemon-owner.mjs" request "$CONFIG_DIR/config.yaml" "\${@:2}"
fi
mkdir -p "$CONFIG_DIR/data"
registry_tmp="$CONFIG_DIR/data/config-registry.json.tmp.\$\$"
cat > "\$registry_tmp" <<JSON
{
  "configPaths": [
    "$PROJECT_CONFIG_RUNTIME_PATH"
  ]
}
JSON
mv "\$registry_tmp" "$CONFIG_DIR/data/config-registry.json"
exec "$NODE_BIN" "$CLI_PATH" --config "$CONFIG_DIR/config.yaml" "\$@"
WRAPPER
chmod +x "$ISOLATED_WRAPPER"

ensure_workspace_deps
ensure_v2_build

if ! "$NODE_BIN" "$CLI_PATH" --version >/dev/null; then
  echo "spur-isolated-daemon: $CLI_PATH failed to load. If node_modules is a stale symlink, run: pnpm install --frozen-lockfile" >&2
  exit 1
fi

WRITE_INSTANCE_ARGS=(
  --user-config "$USER_CONFIG_PATH"
  --base "$CONFIG_DIR/config.yaml"
  --output "$CONFIG_DIR/config.yaml"
)
if [[ "$ISOLATED_AUTH" == host ]]; then
  WRITE_INSTANCE_ARGS+=(--host-auth)
fi
"$NODE_BIN" "$WRITE_INSTANCE_CONFIG_PATH" "${WRITE_INSTANCE_ARGS[@]}"

# Hold the bot lock across both execs for the daemon's lifetime.
if [[ "${SPUR_ISOLATED_WITHOUT_TELEGRAM:-0}" == 1 ]]; then
  WRITE_CONFIG_ARGS+=(--without-telegram)
fi
"$NODE_BIN" "$WRITE_CONFIG_PATH" "${WRITE_CONFIG_ARGS[@]}" \
  --telegram-lock-output "$CONFIG_DIR/telegram-lock"
TELEGRAM_LOCK_PATH="$(<"$CONFIG_DIR/telegram-lock")"
if [[ -n "$TELEGRAM_LOCK_PATH" ]]; then
  exec 9>"$TELEGRAM_LOCK_PATH"
  if ! flock -n 9; then
    echo "Telegram NOT_CONNECTED/owner-busy" >&2
    exec 9>&-
    "$NODE_BIN" "$WRITE_CONFIG_PATH" "${WRITE_CONFIG_ARGS[@]}" --without-telegram
  fi
fi

# Advertise only final configs/lock outcome through the retained owner.
mkdir -p "$CONFIG_DIR/data"
cat > "$CONFIG_DIR/data/config-registry.json" <<JSON
{"configPaths":["$PROJECT_CONFIG_RUNTIME_PATH"]}
JSON

echo "Isolated daemon starting on port $AGENT_PORT"
exec "$NODE_BIN" "$V2_DIR/bin/isolated-daemon-owner.mjs" serve \
  "$CONFIG_DIR/config.yaml" "$CLI_PATH" "$RUNTIME_FILE" \
  "$PROJECT_CONFIG_RUNTIME_PATH" "$CURRENT_WORKTREE"
