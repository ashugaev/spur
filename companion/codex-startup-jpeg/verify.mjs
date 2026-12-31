import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { argv, stdout } from "node:process";
import { URL } from "node:url";

const { WebAssembly } = globalThis;

const packaged = new URL("../../v2/bin/codex-startup-jpeg/", import.meta.url);
const worker = readFileSync(new URL("worker.mjs", packaged), "utf8");
const expected = /const CODEC_SHA256 = "([0-9a-f]{64})";/.exec(worker)?.[1];
const moduleBytes = readFileSync(argv[2] ?? new URL("codec.wasm", packaged));
const digest = createHash("sha256").update(moduleBytes).digest("hex");
if (moduleBytes.length > 512 * 1024 || digest !== expected) throw new Error("JPEG codec digest");

const module = new WebAssembly.Module(moduleBytes);
const abi = Object.fromEntries(
  WebAssembly.Module.exports(module).map(({ name, kind }) => [name, kind]),
);
const expectedAbi = {
  memory: "memory",
  alloc: "function",
  free: "function",
  decode: "function",
  decode_webp: "function",
  encode_matches: "function",
  __data_end: "global",
  __heap_base: "global",
};
if (
  WebAssembly.Module.imports(module).length ||
  Object.keys(abi).length !== Object.keys(expectedAbi).length ||
  Object.entries(expectedAbi).some(([name, kind]) => abi[name] !== kind)
)
  throw new Error("JPEG codec ABI");

// Read the defined memory section. Flags 1 require an explicit, unshared
// wasm32 maximum. WebAssembly.Module already validated structure and lengths.
let offset = 8;
const u32 = () => {
  let value = 0;
  for (let shift = 0; shift <= 28; shift += 7) {
    const part = moduleBytes.readUInt8(offset++);
    value += (part & 127) * 2 ** shift;
    if ((part & 128) === 0) return value;
  }
  throw new Error("Invalid WebAssembly section");
};
let maximum;
while (offset < moduleBytes.length) {
  const section = moduleBytes.readUInt8(offset++);
  const length = u32();
  if (section === 5) {
    if (u32() !== 1 || u32() !== 1) throw new Error("JPEG codec memory flags");
    const minimum = u32();
    maximum = u32();
    if (minimum > maximum || maximum !== 3072) throw new Error("Image codec memory bound");
    break;
  }
  offset += length;
}
if (maximum === undefined) throw new Error("JPEG codec memory missing");
stdout.write(`${digest} ${moduleBytes.length} bytes, no imports, max ${maximum} pages\n`);
