import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { create } from "tar";
import { expect, test } from "vitest";

test.skipIf(process.platform === "win32")(
  "node-gyp streams and verifies a header archive with tar 8",
  async () => {
    const webRequire = createRequire(
      new URL("../../../packages/web/package.json", import.meta.url),
    );
    const nodeGyp = webRequire.resolve("node-gyp/bin/node-gyp.js");
    expect(createRequire(nodeGyp)("tar/package.json").version).toBe("8.0.2");
    const cwd = await mkdtemp(join(tmpdir(), "spur-node-gyp-tar-"));
    const server = createServer();
    try {
      const source = join(cwd, `node-${process.version}`, "include", "node");
      const archiveName = `node-${process.version}-headers.tar.gz`;
      const archive = join(cwd, archiveName);
      const devdir = join(cwd, "dev");
      const header = "/* synthetic Node header */\n";
      await mkdir(source, { recursive: true });
      await writeFile(join(source, "node.h"), header);
      await writeFile(join(source, "README.txt"), "Ignored by node-gyp");
      await create({ cwd, file: archive, gzip: true }, [`node-${process.version}`]);
      const archiveBytes = await readFile(archive);
      const checksum = createHash("sha256").update(archiveBytes).digest("hex");
      server.on("request", (request, response) => {
        if (request.url === `/${process.version}/${archiveName}`) {
          response.end(archiveBytes);
        } else if (request.url === `/${process.version}/SHASUMS256.txt`) {
          response.end(`${checksum}  ${archiveName}\n`);
        } else {
          response.writeHead(404).end();
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;

      await promisify(execFile)(
        process.execPath,
        [
          nodeGyp,
          "install",
          "--dist-url",
          `http://127.0.0.1:${port}`,
          "--noproxy",
          "127.0.0.1",
          "--devdir",
          devdir,
        ],
        { cwd },
      );

      const installed = join(devdir, process.versions.node, "include", "node");
      expect(await readdir(installed)).toEqual(["node.h"]);
      expect(await readFile(join(installed, "node.h"), "utf8")).toBe(header);
    } finally {
      server.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
