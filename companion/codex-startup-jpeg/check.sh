#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

build_dir="$(mktemp -d)"
trap 'test ! -d "$build_dir" || rm -r -- "$build_dir"' EXIT
node verify.mjs

for run in first second; do
  env -i PATH="$PATH" HOME="$HOME" \
    CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" \
    CARGO_TARGET_DIR="$build_dir/$run" RUSTFLAGS='-C link-arg=--max-memory=134217728' \
    cargo +1.88.0 build --locked --release --target wasm32-unknown-unknown
  node verify.mjs "$build_dir/$run/wasm32-unknown-unknown/release/spur_codex_startup_jpeg.wasm"
done
cmp "$build_dir/first/wasm32-unknown-unknown/release/spur_codex_startup_jpeg.wasm" \
  "$build_dir/second/wasm32-unknown-unknown/release/spur_codex_startup_jpeg.wasm"
