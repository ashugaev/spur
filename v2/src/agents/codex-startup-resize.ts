import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

const ORIGINAL_EDGE_LIMIT = 6000;
const ORIGINAL_PIXELS = 4096 ** 2;
const PREPARED_PIXELS = 3200 ** 2;
const PATCH_EDGE = 32;
const PATCH_BUDGET = 10_000;
const CONVERSION_DEADLINE_MS = 15_000;
const SLICE_MS = 5;

export const CODEX_PREPARED_PNG_BYTES = 32 * 1024 * 1024;

export interface CodexImageSize {
  width: number;
  height: number;
}

function fitsOriginalProfile(width: number, height: number): boolean {
  return (
    Math.max(width, height) <= ORIGINAL_EDGE_LIMIT &&
    Math.ceil(width / PATCH_EDGE) * Math.ceil(height / PATCH_EDGE) <= PATCH_BUDGET
  );
}

export function codexOriginalResize({ width, height }: CodexImageSize): CodexImageSize | null {
  if (width * height > ORIGINAL_PIXELS || fitsOriginalProfile(width, height)) return null;
  const edgeScale = Math.min(1, ORIGINAL_EDGE_LIMIT / Math.max(width, height));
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
    targetWidth * targetHeight <= PREPARED_PIXELS &&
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
  input: Buffer,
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

function compareHorizontalPixels(
  row: Float32Array,
  output: Buffer,
  outputIndex: number,
  kernels: TriangleKernel[],
  first: number,
  start: number,
  end: number,
): boolean {
  const f32 = Math.fround;
  for (let x = start; x < end; x++) {
    const kernel = kernels[x];
    if (!kernel) return false;
    const offset = (kernel.left - first) * 4;
    for (let channel = 0; channel < 4; channel++) {
      let sum = 0;
      for (let j = 0; j < kernel.weights.length; j++) {
        sum = f32(
          sum + f32((row[offset + j * 4 + channel] as number) * (kernel.weights[j] as number)),
        );
      }
      if (Math.round(Math.max(0, Math.min(255, sum))) !== output[outputIndex++]) return false;
    }
  }
  return true;
}

export async function matchesCodexOriginalResize(
  source: Buffer,
  prepared: Buffer,
  original: CodexImageSize,
  target: CodexImageSize,
): Promise<boolean> {
  const deadline = performance.now() + CONVERSION_DEADLINE_MS;
  const { default: sharp } = await import("sharp");
  const decode = (bytes: Buffer, limitInputPixels: number) =>
    sharp(bytes, { failOn: "warning", limitInputPixels })
      .ensureAlpha()
      .raw({ depth: "uchar" })
      .toBuffer();
  const input = await decode(source, ORIGINAL_PIXELS);
  if (performance.now() >= deadline) return false;
  const output = await decode(prepared, PREPARED_PIXELS);
  if (performance.now() >= deadline) return false;
  const stride = original.width * 4;
  if (
    input.length !== stride * original.height ||
    output.length !== target.width * target.height * 4
  )
    return false;

  const horizontal: TriangleKernel[] = [];
  // A very wide source can spend the full pixel budget on one row. Compare
  // strips of that row so both intermediate storage and CPU slices stay bounded.
  const ratio = Math.max(1, original.width / target.width);
  const stripWidth = Math.max(1, Math.min(1024, Math.floor(4096 / ratio)));
  const row = new Float32Array(
    Math.min(original.width, Math.ceil((stripWidth + 2) * ratio) + 2) * 4,
  );
  let sliceEnd = performance.now() + SLICE_MS;
  const pause = async () => {
    if (performance.now() >= deadline) return false;
    await yieldToEventLoop();
    const now = performance.now();
    sliceEnd = now + SLICE_MS;
    return now < deadline;
  };
  const cacheKernels = original.width <= ORIGINAL_EDGE_LIMIT;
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
      const columns = (last.left + last.weights.length - first) * 4;
      const base = left * stride + first * 4;
      for (let column = 0; column < columns; column += sampleBatch) {
        const stop = Math.min(columns, column + sampleBatch);
        fillVerticalChannels(input, row, stride, base, weights, column, stop);
        if (performance.now() >= sliceEnd && !(await pause())) return false;
      }
      const outputBase = (y * target.width + start) * 4;
      const outputBatch = cacheKernels ? 64 : 1;
      for (let x = 0; x < kernels.length; x += outputBatch) {
        if (
          !compareHorizontalPixels(
            row,
            output,
            outputBase + x * 4,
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
  return performance.now() < deadline;
}
