import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import {
  CODEX_IMAGE_EDGE_LIMIT,
  matchesCodexRgba,
  resizeCodexRgb,
  type CodexImageSize,
} from "./codex-startup-resize.js";

// The legacy Codex JPEG path handles this bounded baseline subset without
// profile conversion or orientation changes.
export function codexStartupJpegSize(buffer: Buffer, maxPixels: number): CodexImageSize | null {
  if (buffer.length < 4 || buffer.readUInt16BE(0) !== 0xffd8) return null;
  let offset = 2;
  let size: CodexImageSize | undefined;
  let jfifSeen = false;
  const quantization = new Set<number>();
  const quantizationUsed = new Set<number>();
  const huffman = new Set<number>();
  while (offset + 4 <= buffer.length) {
    const marker = buffer.readUInt16BE(offset);
    const length = buffer.readUInt16BE(offset + 2);
    const start = offset + 4;
    const end = offset + 2 + length;
    if (length < 2 || end > buffer.length) return null;
    offset = end;
    const data = buffer.subarray(start, end);
    switch (marker) {
      case 0xffe0:
        if (
          jfifSeen ||
          start !== 6 ||
          data.length !== 14 ||
          data.toString("latin1", 0, 5) !== "JFIF\0" ||
          data[5] !== 1 ||
          data.readUInt8(6) > 2 ||
          data.readUInt8(7) > 2 ||
          !data.readUInt16BE(8) ||
          !data.readUInt16BE(10) ||
          data.readUInt16BE(12) !== 0
        )
          return null;
        jfifSeen = true;
        break;
      case 0xffdb:
        if (!data.length || data.length % 65) return null;
        for (let cursor = 0; cursor < data.length; cursor += 65) {
          const id = data.readUInt8(cursor);
          if (id > 1 || quantization.has(id) || data.subarray(cursor + 1, cursor + 65).includes(0))
            return null;
          quantization.add(id);
        }
        break;
      case 0xffc0: {
        if (size || data.length !== 15 || data[0] !== 8 || data[5] !== 3) return null;
        const height = data.readUInt16BE(1);
        const width = data.readUInt16BE(3);
        if (
          !width ||
          !height ||
          Math.max(width, height) > CODEX_IMAGE_EDGE_LIMIT ||
          width * height > maxPixels
        )
          return null;
        for (let component = 1; component <= 3; component++) {
          const entry = component * 3 + 3;
          const sampling = data.readUInt8(entry + 1);
          if (
            data[entry] !== component ||
            data.readUInt8(entry + 2) > 1 ||
            (component === 1 ? ![0x11, 0x21, 0x22].includes(sampling) : sampling !== 0x11)
          )
            return null;
          quantizationUsed.add(data.readUInt8(entry + 2));
        }
        size = { width, height };
        break;
      }
      case 0xffc4:
        if (!data.length) return null;
        for (let cursor = 0; cursor < data.length; ) {
          if (cursor + 17 > data.length) return null;
          const id = data.readUInt8(cursor++);
          if (![0, 1, 16, 17].includes(id) || huffman.has(id)) return null;
          let slots = 1;
          let symbols = 0;
          for (let depth = 0; depth < 16; depth++) {
            const count = data.readUInt8(cursor++);
            slots = slots * 2 - count;
            symbols += count;
            if (slots <= 0) return null;
          }
          if (!symbols || symbols > (id < 16 ? 12 : 162) || cursor + symbols > data.length)
            return null;
          const values = new Set<number>();
          for (let index = 0; index < symbols; index++) {
            const value = data.readUInt8(cursor++);
            if (
              values.has(value) ||
              (id < 16
                ? value > 11
                : value !== 0 && value !== 0xf0 && ((value & 15) === 0 || (value & 15) > 10))
            )
              return null;
            values.add(value);
          }
          huffman.add(id);
        }
        break;
      case 0xffda:
        if (!size || data.length !== 10 || data[0] !== 3 || data.readUIntBE(7, 3) !== 0x003f00)
          return null;
        for (const id of quantizationUsed) if (!quantization.has(id)) return null;
        for (let component = 1; component <= 3; component++) {
          const entry = component * 2 - 1;
          const tables = data.readUInt8(entry + 1);
          if (
            data[entry] !== component ||
            !huffman.has(tables >> 4) ||
            !huffman.has(16 | (tables & 15))
          )
            return null;
        }
        if (end >= buffer.length - 2) return null;
        for (
          let position = buffer.indexOf(255, end);
          position >= 0;
          position = buffer.indexOf(255, position + 2)
        ) {
          const next = buffer[position + 1];
          if (next === 0) continue;
          return next === 0xd9 && position + 2 === buffer.length ? size : null;
        }
        return null;
      default:
        return null;
    }
  }
  return null;
}

let workerActive = false;

export function matchesCodexStartupJpeg(
  source: Buffer,
  prepared: Buffer,
  original: CodexImageSize,
  target: CodexImageSize,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return matchesCodexStartupCodec("jpeg", source, prepared, original, target, deadline, signal);
}

export async function matchesCodexStartupCodec(
  codec: "jpeg" | "webp",
  source: Buffer,
  prepared: Buffer,
  original: CodexImageSize,
  target: CodexImageSize,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const expired = () => signal?.aborted || performance.now() >= deadline;
  if (workerActive || expired()) return false;
  workerActive = true;
  let worker: Worker | undefined;
  let timer: NodeJS.Timeout | undefined;
  let close: Promise<number> | undefined;
  let reply: ((result: unknown) => void) | undefined;
  const status = { closed: false };
  let matched: boolean;
  const stop = () => {
    status.closed = true;
    reply?.(null);
    if (worker) close ??= worker.terminate();
  };
  async function request(
    kind: "decode" | "encode" | "webpSource" | "webpPrepared",
    size: CodexImageSize,
    encoded: Buffer,
    rgb?: Uint8Array<ArrayBuffer>,
  ): Promise<unknown> {
    if (!worker || status.closed) return null;
    const bytes = Uint8Array.from(encoded);
    const transfers = [bytes.buffer];
    if (rgb) transfers.push(rgb.buffer);
    const pending = new Promise<unknown>((resolve) => {
      reply = resolve;
    });
    worker.postMessage({ kind, ...size, bytes, rgb }, transfers);
    return pending;
  }
  try {
    worker = new Worker(new URL("../../bin/codex-startup-jpeg/worker.mjs", import.meta.url), {
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
    });
    worker.on("message", (result: unknown) => {
      const pending = reply;
      reply = undefined;
      if (pending) pending(result);
      else stop();
    });
    worker.once("error", stop);
    worker.once("exit", stop);
    signal?.addEventListener("abort", stop, { once: true });
    timer = setTimeout(stop, Math.max(1, deadline - performance.now()));
    const channels = codec === "webp" ? 4 : 3;
    let decoded = await request(codec === "webp" ? "webpSource" : "decode", original, source);
    if (
      !(decoded instanceof Uint8Array) ||
      decoded.byteLength !== original.width * original.height * channels
    )
      return false;
    if (codec === "webp") {
      const output = await request("webpPrepared", target, prepared);
      matched =
        output instanceof Uint8Array &&
        !status.closed &&
        (await matchesCodexRgba(decoded, output, original, target, deadline, signal)) &&
        !status.closed;
    } else {
      const resized = await resizeCodexRgb(decoded, original, target, deadline, signal);
      decoded = null;
      if (!resized || status.closed || expired()) return false;
      matched = (await request("encode", target, prepared, resized)) === true && !status.closed;
    }
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    try {
      stop();
      await close;
    } finally {
      workerActive = false;
    }
  }
  return matched && !expired();
}
