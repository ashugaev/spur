import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform, isWritable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import * as tar8 from "tar";
import { expect, test } from "vitest";

interface ExtractOptions {
  strip: number;
  cwd: string;
  filter: (path: string) => boolean;
  onwarn: (code: string, message: string) => void;
}

test("node-gyp-owned tar preserves its writable header-download extraction boundary", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const webRequire = createRequire(join(root, "packages/web/package.json"));
  const nodeGypPackage = webRequire.resolve("node-gyp/package.json");
  const nodeGypRequire = createRequire(nodeGypPackage);
  const directRequire = createRequire(join(root, "v2/package.json"));
  expect(webRequire("node-gyp/package.json")).toMatchObject({
    version: "12.3.0",
    dependencies: { tar: "^7.5.4" },
  });
  expect(nodeGypRequire("tar/package.json")).toMatchObject({ version: "7.5.21" });
  expect(directRequire("tar/package.json")).toMatchObject({ version: "8.0.2" });
  expect(nodeGypRequire.resolve("tar")).not.toBe(directRequire.resolve("tar"));
  const tar7 = nodeGypRequire("tar") as {
    extract: (options: ExtractOptions) => NodeJS.WritableStream;
  };

  const path = "node-v24.20.0/include/node/fixture.h";
  const bytes = Buffer.from("/* synthetic header; never written */\n");
  const header = Buffer.alloc(512);
  new tar8.Header({ path, type: "File", mode: 0o644, size: bytes.length }).encode(header);
  const archive = gzipSync(
    Buffer.concat([
      header,
      bytes,
      Buffer.alloc((512 - (bytes.length % 512)) % 512),
      Buffer.alloc(1024),
    ]),
  );
  const cwd = await mkdtemp(join(tmpdir(), "spur-node-gyp-tar-"));
  const visited: string[] = [];
  const warnings: string[] = [];
  const options: ExtractOptions = {
    strip: 1,
    cwd,
    filter: (name) => {
      visited.push(name);
      return false;
    },
    onwarn: (code, message) => {
      warnings.push(`${code}: ${message}`);
    },
  };
  try {
    expect(await readdir(cwd)).toEqual([]);
    const destination = tar7.extract(options);
    expect(isWritable(destination)).toBe(true);
    expect(destination).not.toBeInstanceOf(Promise);
    const checksum = createHash("sha256");
    const chunks = Array.from({ length: Math.ceil(archive.length / 17) }, (_, index) =>
      archive.subarray(index * 17, (index + 1) * 17),
    );
    await pipeline(
      Readable.from(chunks),
      new Transform({
        transform(chunk, _encoding, callback) {
          checksum.update(chunk);
          callback(null, chunk);
        },
      }),
      destination,
    );
    expect(checksum.digest("hex")).toBe(createHash("sha256").update(archive).digest("hex"));
    // The parser filter sees the original name before Unpack applies strip.
    expect(visited).toEqual([path]);
    expect(warnings).toEqual([]);
    expect(await readdir(cwd)).toEqual([]);

    // tar 8 types require a file option; the missing one is what this call proves.
    const incompatible = tar8.extract(options as unknown as Parameters<typeof tar8.extract>[0]);
    expect(incompatible).toBeInstanceOf(Promise);
    await expect(incompatible).rejects.toThrow("extract needs input or file");
    expect(await readdir(cwd)).toEqual([]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
