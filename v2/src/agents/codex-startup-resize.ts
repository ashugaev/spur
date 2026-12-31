import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

export const CODEX_IMAGE_EDGE_LIMIT = 6000;
export const CODEX_ORIGINAL_PIXELS = 4096 ** 2;
export const CODEX_PREPARED_PIXELS = 3200 ** 2;
const PATCH_EDGE = 32;
const PATCH_BUDGET = 10_000;
const SLICE_MS = 5;

export const CODEX_PREPARED_IMAGE_BYTES = 32 * 1024 * 1024;

export interface CodexImageSize {
  width: number;
  height: number;
}

function fitsOriginalProfile(width: number, height: number): boolean {
  return (
    Math.max(width, height) <= CODEX_IMAGE_EDGE_LIMIT &&
    Math.ceil(width / PATCH_EDGE) * Math.ceil(height / PATCH_EDGE) <= PATCH_BUDGET
  );
}

export function codexOriginalResize({ width, height }: CodexImageSize): CodexImageSize | null {
  if (width * height > CODEX_ORIGINAL_PIXELS || fitsOriginalProfile(width, height)) return null;
  const edgeScale = Math.min(1, CODEX_IMAGE_EDGE_LIMIT / Math.max(width, height));
  let targetWidth = Math.max(1, Math.round(width * edgeScale));
  let targetHeight = Math.max(1, Math.round(height * edgeScale));
  if (!fitsOriginalProfile(targetWidth, targetHeight)) {
    let scale = Math.sqrt((PATCH_EDGE ** 2 * PATCH_BUDGET) / targetWidth / targetHeight);
    const widthPatches = (targetWidth * scale) / PATCH_EDGE;
    const heightPatches = (targetHeight * scale) / PATCH_EDGE;
    scale *= Math.min(
      Math.floor(widthPatches) / widthPatches,
      Math.floor(heightPatches) / heightPatches,
    );
    targetWidth = Math.max(1, Math.floor(targetWidth * scale));
    targetHeight = Math.max(1, Math.floor(targetHeight * scale));
  }
  return targetWidth <= width &&
    targetHeight <= height &&
    (targetWidth < width || targetHeight < height) &&
    targetWidth * targetHeight <= CODEX_PREPARED_PIXELS &&
    fitsOriginalProfile(targetWidth, targetHeight)
    ? { width: targetWidth, height: targetHeight }
    : null;
}

type TriangleKernel = { left: number; weights: number[] };

function triangleKernel(input: number, output: number, position: number): TriangleKernel {
  // The image crate rounds every operation to f32, including vertical output.
  const f32 = Math.fround;
  const ratio = f32(input / output);
  const support = Math.max(1, ratio);
  const center = f32(f32(position + 0.5) * ratio);
  const left = Math.max(0, Math.min(input - 1, Math.floor(f32(center - support))));
  const right = Math.min(input, Math.max(left + 1, Math.ceil(f32(center + support))));
  const offset = f32(center - 0.5);
  const weights: number[] = [];
  let total = 0;
  for (let index = left; index < right; index++) {
    const distance = Math.abs(f32(f32(index - offset) / support));
    const weight = distance < 1 ? f32(1 - distance) : 0;
    weights.push(weight);
    total = f32(total + weight);
  }
  return { left, weights: weights.map((weight) => f32(weight / total)) };
}

function fillVerticalChannels(
  input: Uint8Array,
  row: Float32Array,
  stride: number,
  base: number,
  weights: number[],
  start: number,
  end: number,
): void {
  const f32 = Math.fround;
  for (let column = start; column < end; column++) {
    let sum = 0;
    for (let j = 0; j < weights.length; j++) {
      sum = f32(sum + f32((input[base + j * stride + column] as number) * (weights[j] as number)));
    }
    row[column] = sum;
  }
}

function projectHorizontalPixels(
  row: Float32Array,
  output: Uint8Array,
  outputIndex: number,
  channels: 3 | 4,
  kernels: TriangleKernel[],
  first: number,
  start: number,
  end: number,
): boolean {
  const f32 = Math.fround;
  for (let x = start; x < end; x++) {
    const kernel = kernels[x];
    if (!kernel) return false;
    const offset = (kernel.left - first) * channels;
    for (let channel = 0; channel < channels; channel++) {
      let sum = 0;
      for (let j = 0; j < kernel.weights.length; j++) {
        sum = f32(
          sum +
            f32((row[offset + j * channels + channel] as number) * (kernel.weights[j] as number)),
        );
      }
      const pixel = Math.round(Math.max(0, Math.min(255, sum)));
      if (channels === 3) output[outputIndex] = pixel;
      else if (pixel !== output[outputIndex]) return false;
      outputIndex++;
    }
  }
  return true;
}

export async function matchesCodexOriginalResize(
  source: Buffer,
  prepared: Buffer,
  original: CodexImageSize,
  target: CodexImageSize,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const { default: sharp } = await import("sharp");
  const decode = (bytes: Buffer, limitInputPixels: number) =>
    sharp(bytes, { failOn: "warning", limitInputPixels })
      .ensureAlpha()
      .raw({ depth: "uchar" })
      .toBuffer();
  const input = await decode(source, CODEX_ORIGINAL_PIXELS);
  if (signal?.aborted || performance.now() >= deadline) return false;
  const output = await decode(prepared, CODEX_PREPARED_PIXELS);
  return matchesCodexRgba(input, output, original, target, deadline, signal);
}

export function matchesCodexRgba(
  input: Uint8Array,
  output: Uint8Array,
  original: CodexImageSize,
  target: CodexImageSize,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return projectCodexResize(input, output, original, target, 4, deadline, signal);
}

export async function resizeCodexRgb(
  input: Uint8Array,
  original: CodexImageSize,
  target: CodexImageSize,
  deadline: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const output = new Uint8Array(target.width * target.height * 3);
  return (await projectCodexResize(input, output, original, target, 3, deadline, signal))
    ? output
    : null;
}

async function projectCodexResize(
  input: Uint8Array,
  output: Uint8Array,
  original: CodexImageSize,
  target: CodexImageSize,
  channels: 3 | 4,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const stride = original.width * channels;
  if (
    input.length !== stride * original.height ||
    output.length !== target.width * target.height * channels ||
    signal?.aborted ||
    performance.now() >= deadline
  )
    return false;

  const horizontal: TriangleKernel[] = [];
  // A very wide source can spend the full pixel budget on one row. Compare
  // strips of that row so both intermediate storage and CPU slices stay bounded.
  const ratio = Math.max(1, original.width / target.width);
  const stripWidth = Math.max(1, Math.min(1024, Math.floor(4096 / ratio)));
  const row = new Float32Array(
    Math.min(original.width, Math.ceil((stripWidth + 2) * ratio) + 2) * channels,
  );
  let sliceEnd = performance.now() + SLICE_MS;
  const pause = async () => {
    if (signal?.aborted || performance.now() >= deadline) return false;
    await yieldToEventLoop();
    const now = performance.now();
    sliceEnd = now + SLICE_MS;
    return now < deadline && !signal?.aborted;
  };
  const cacheKernels = original.width <= CODEX_IMAGE_EDGE_LIMIT;
  for (let y = 0; y < target.height; y++) {
    const { left, weights } = triangleKernel(original.height, target.height, y);
    const sampleBatch = Math.max(1, Math.floor(20_000 / weights.length));
    for (let start = 0; start < target.width; start += stripWidth) {
      const end = Math.min(start + stripWidth, target.width);
      const kernels: TriangleKernel[] = [];
      for (let x = start; x < end; x++) {
        const kernel = horizontal[x] ?? triangleKernel(original.width, target.width, x);
        if (y === 0 && cacheKernels) horizontal.push(kernel);
        kernels.push(kernel);
        if ((x % 64 === 0 || !cacheKernels) && performance.now() >= sliceEnd && !(await pause()))
          return false;
      }
      const first = kernels[0]?.left ?? 0;
      const last = kernels.at(-1);
      if (!last) return false;
      const columns = (last.left + last.weights.length - first) * channels;
      const base = left * stride + first * channels;
      for (let column = 0; column < columns; column += sampleBatch) {
        const stop = Math.min(columns, column + sampleBatch);
        fillVerticalChannels(input, row, stride, base, weights, column, stop);
        if (performance.now() >= sliceEnd && !(await pause())) return false;
      }
      const outputBase = (y * target.width + start) * channels;
      const outputBatch = cacheKernels ? 64 : 1;
      for (let x = 0; x < kernels.length; x += outputBatch) {
        if (
          !projectHorizontalPixels(
            row,
            output,
            outputBase + x * channels,
            channels,
            kernels,
            first,
            x,
            Math.min(kernels.length, x + outputBatch),
          )
        )
          return false;
        if (performance.now() >= sliceEnd && !(await pause())) return false;
      }
    }
  }
  return !signal?.aborted && performance.now() < deadline;
}
