# Codex startup image codec

Run `bash companion/codex-startup-jpeg/check.sh` with Rust 1.88.0 and its
`wasm32-unknown-unknown` target. The check builds twice in clean directories and
verifies the shipped digest, ABI, and 192 MiB memory maximum.

To regenerate after a reviewed source or lock change, use the build command in
`check.sh`. Copy the release `spur_codex_startup_jpeg.wasm` into
`v2/bin/codex-startup-jpeg/codec.wasm`, update the digest in its sibling
`worker.mjs`, then rerun the check and Codex startup fixtures.

The crate matches the legacy JPEG and WebP codecs of Codex 0.180.0. It
decodes JPEG RGB and compares the quality-85 encoded stream against the
prepared bytes. It decodes static WebP to straight RGBA for exact pixel
comparison. Both use Spur's shared Triangle resize. Rust is a regeneration
tool. The package ships the fixed WASM and Worker.
