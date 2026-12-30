import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { URL } from "node:url";
import { parentPort } from "node:worker_threads";

const { WebAssembly } = globalThis;

const CODEC_SHA256 = "fb00b029052557b32c7bc2bf3d823750fca907d109962c735672b5b330146ceb";
const CODEC_BYTES = 512 * 1024;
const MEMORY_BYTES = 192 * 1024 * 1024;
const SOURCE_PIXELS = 4096 ** 2;
const PREPARED_PIXELS = 3200 ** 2;
const SOURCE_BYTES = 5 * 1024 * 1024;
const PREPARED_BYTES = 32 * 1024 * 1024;
const PREPARED_WEBP_BYTES = 40 * 1024 * 1024;

async function loadCodec() {
  const file = await open(
    new URL("./codec.wasm", import.meta.url),
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  let bytes;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > CODEC_BYTES) throw new Error("Invalid JPEG codec asset");
    const storage = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < storage.length) {
      const { bytesRead } = await file.read(storage, offset, storage.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("Changed JPEG codec asset");
    bytes = storage.subarray(0, offset);
  } finally {
    await file.close();
  }
  // The fixed reviewed digest binds the no-import module and its memory maximum.
  if (createHash("sha256").update(bytes).digest("hex") !== CODEC_SHA256)
    throw new Error("Wrong JPEG codec digest");
  const module = await WebAssembly.compile(bytes);
  if (WebAssembly.Module.imports(module).length) throw new Error("Unexpected JPEG codec imports");
  const expected = {
    memory: "memory",
    alloc: "function",
    free: "function",
    decode: "function",
    decode_webp: "function",
    encode_matches: "function",
    __data_end: "global",
    __heap_base: "global",
  };
  const actual = WebAssembly.Module.exports(module);
  if (
    actual.length !== Object.keys(expected).length ||
    actual.some(({ name, kind }) => expected[name] !== kind)
  )
    throw new Error("Unexpected JPEG codec exports");
  return (await WebAssembly.instantiate(module)).exports;
}

const codec = await loadCodec();
const {
  memory,
  alloc,
  free,
  decode,
  decode_webp: decodeWebp,
  encode_matches: encodeMatches,
} = codec;

function range(pointer, length) {
  const buffer = memory.buffer;
  if (
    !(buffer instanceof ArrayBuffer) ||
    buffer.byteLength > MEMORY_BYTES ||
    !Number.isInteger(pointer) ||
    pointer <= 0 ||
    !Number.isInteger(length) ||
    length <= 0 ||
    pointer + length > buffer.byteLength
  )
    throw new Error("Invalid JPEG codec allocation");
  return new Uint8Array(buffer, pointer, length);
}

function bytes(value, limit) {
  return (
    value instanceof Uint8Array &&
    value.buffer instanceof ArrayBuffer &&
    value.byteOffset === 0 &&
    value.byteLength === value.buffer.byteLength &&
    value.byteLength > 0 &&
    value.byteLength <= limit
  );
}

let next;
parentPort.on("message", (message) => {
  if (
    next === null ||
    !message ||
    typeof message !== "object" ||
    (next === undefined
      ? message.kind !== "decode" && message.kind !== "webpSource"
      : message.kind !== next)
  )
    throw new Error("Invalid image codec message");
  const { kind, width, height, bytes: encoded, rgb } = message;
  const source = kind === "decode" || kind === "webpSource";
  const webp = kind === "webpSource" || kind === "webpPrepared";
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 6000 ||
    height > 6000 ||
    width * height > (source ? SOURCE_PIXELS : PREPARED_PIXELS) ||
    !bytes(encoded, source ? SOURCE_BYTES : webp ? PREPARED_WEBP_BYTES : PREPARED_BYTES)
  )
    throw new Error("Invalid image codec dimensions or bytes");
  const pixelBytes = width * height * (webp ? 4 : 3);
  if (
    kind === "encode" ? !bytes(rgb, pixelBytes) || rgb.byteLength !== pixelBytes : rgb !== undefined
  )
    throw new Error("Invalid image codec raster");
  let input = 0;
  let pixels = 0;
  try {
    input = alloc(encoded.byteLength);
    range(input, encoded.byteLength).set(encoded);
    pixels = alloc(pixelBytes);
    range(pixels, pixelBytes);
    if (kind !== "encode") {
      next = source ? (webp ? "webpPrepared" : "encode") : null;
      const decoded = webp
        ? decodeWebp(input, encoded.byteLength, pixels, pixelBytes, width, height, Number(!source))
        : decode(input, encoded.byteLength, pixels, pixelBytes, width, height);
      if (decoded !== 1) {
        parentPort.postMessage(null);
        return;
      }
      const output = range(pixels, pixelBytes).slice();
      parentPort.postMessage(output, [output.buffer]);
    } else {
      next = null;
      range(pixels, pixelBytes).set(rgb);
      parentPort.postMessage(
        encodeMatches(pixels, pixelBytes, input, encoded.byteLength, width, height) === 1,
      );
    }
  } finally {
    if (pixels) {
      range(pixels, pixelBytes);
      free(pixels, pixelBytes);
    }
    if (input) {
      range(input, encoded.byteLength);
      free(input, encoded.byteLength);
    }
  }
});
