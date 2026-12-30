# Native Codex WebP receipts

Synthetic 4096 × 4096 sources. The prepared fixtures are the 3200 × 3200
`image/webp` payloads emitted by Codex 0.180.0 with Original detail in an
isolated, network-denied `debug prompt-input` run.

- `extended-source.webp` uses VP8X, compressed ALPH and VP8. The prepared
  VP8L has 2,550,409 alpha-zero pixels with nonblack RGB.
- `lossless-source.webp` uses VP8L. The prepared image also uses VP8L.
- `extended-changed-hidden-red.webp` is the extended prepared image with
  one alpha-zero pixel's red channel XORed with 1 and losslessly re-encoded
  with image-webp 0.2.4. The decoder readback matched the changed raster.
