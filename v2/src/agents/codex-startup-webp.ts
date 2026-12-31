import { CODEX_IMAGE_EDGE_LIMIT, type CodexImageSize } from "./codex-startup-resize.js";

export const CODEX_PREPARED_WEBP_BYTES = 40 * 1024 * 1024;

function vp8Size(data: Buffer): CodexImageSize | null {
  if (data.length < 11 || data.readUIntBE(3, 3) !== 0x9d012a) return null;
  const tag = data.readUIntLE(0, 3);
  const firstPartition = tag >>> 5;
  const width = data.readUInt16LE(6);
  const height = data.readUInt16LE(8);
  if (
    tag & 1 ||
    !(tag & 16) ||
    ((tag >> 1) & 7) > 3 ||
    !firstPartition ||
    firstPartition > data.length - 10 ||
    (width | height) & 0xc000
  )
    return null;
  return { width, height };
}

/** Validate only static profiles observed in the native Original-detail path. */
export function codexStartupWebpSize(
  buffer: Buffer,
  maxPixels: number,
  prepared: boolean,
): CodexImageSize | null {
  if (
    buffer.length < 20 ||
    buffer.toString("latin1", 0, 4) !== "RIFF" ||
    buffer.readUInt32LE(4) !== buffer.length - 8 ||
    buffer.toString("latin1", 8, 12) !== "WEBP"
  )
    return null;

  let offset = 12;
  function chunk(type: string): Buffer | null {
    if (offset + 8 > buffer.length || buffer.toString("latin1", offset, offset + 4) !== type)
      return null;
    const length = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    const padded = end + (length & 1);
    if (padded > buffer.length || (end !== padded && buffer[end] !== 0)) return null;
    offset = padded;
    return buffer.subarray(start, end);
  }

  let size: CodexImageSize | null;
  const lossless = chunk("VP8L");
  if (lossless) {
    if (lossless.length < 6 || lossless[0] !== 0x2f) return null;
    const bits = lossless.readUInt32LE(1);
    if (bits >>> 29) return null;
    size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  } else {
    if (prepared) return null;
    const extended = chunk("VP8X");
    if (extended) {
      if (extended.length !== 10 || extended.readUInt32LE(0) !== 0x10) return null;
      const alpha = chunk("ALPH");
      if (!alpha || alpha.length < 2 || alpha[0] !== 1) return null;
    }
    const lossy = chunk("VP8 ");
    size = lossy && vp8Size(lossy);
    if (
      extended &&
      size &&
      (extended.readUIntLE(4, 3) + 1 !== size.width ||
        extended.readUIntLE(7, 3) + 1 !== size.height)
    )
      return null;
  }
  return size &&
    offset === buffer.length &&
    size.width > 0 &&
    size.height > 0 &&
    Math.max(size.width, size.height) <= CODEX_IMAGE_EDGE_LIMIT &&
    size.width * size.height <= maxPixels
    ? size
    : null;
}
