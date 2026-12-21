import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import { expect, test } from "vitest";
import { acquireReviewReceiptLock } from "../../src/review-receipt-lock.js";

async function compileLockFixture(directory: string) {
  await writeFile(join(directory, "package.json"), '{"type":"module"}');
  for (const name of ["review-receipt-lock", "github-app"]) {
    const source = await readFile(new URL(`../../src/${name}.ts`, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
    });
    await writeFile(join(directory, `${name}.js`), outputText);
  }
}

test("holds legacy and live ownership, then reconciles an interrupted owner once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spur-review-receipt-lock-"));
  const lock = join(directory, "code.json.lock");
  try {
    await writeFile(lock, "");
    await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
    expect(await readFile(lock, "utf8")).toBe("");
    await rm(lock);

    const release = await acquireReviewReceiptLock(lock);
    try {
      await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
    } finally {
      release();
    }
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
    if (process.platform !== "linux") return;

    await compileLockFixture(directory);
    const entry = join(directory, "holder.js");
    await writeFile(
      entry,
      [
        'import { acquireReviewReceiptLock } from "./review-receipt-lock.js";',
        "await acquireReviewReceiptLock(process.argv[2]);",
        "process.send('locked');",
        "process.on('message', () => {});",
      ].join("\n"),
    );
    const holder = fork(entry, [lock], {
      execArgv: [],
      env: {},
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const exited = once(holder, "exit");
    let owner: string;
    try {
      const [ready] = await Promise.race([once(holder, "message"), exited]);
      expect(ready).toBe("locked");
      owner = await readFile(lock, "utf8");
      await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
      expect(await readFile(lock, "utf8")).toBe(owner);
    } finally {
      holder.kill("SIGKILL");
      await exited;
    }

    const interrupted = JSON.parse(owner) as { scope: string; pid: number };
    await writeFile(lock, JSON.stringify({ ...interrupted, scope: "foreign" }));
    await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
    await writeFile(lock, owner);
    const alias = join(directory, "alias");
    await symlink(directory, alias, "dir");
    const contenders = await Promise.allSettled([
      acquireReviewReceiptLock(lock),
      acquireReviewReceiptLock(join(alias, "code.json.lock")),
    ]);
    const recovered = contenders.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    try {
      expect(recovered).toHaveLength(1);
      await expect(acquireReviewReceiptLock(lock)).rejects.toThrow("attempt-locked");
    } finally {
      for (const releaseRecovered of recovered) releaseRecovered();
    }
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 10_000);

test.skipIf(process.platform !== "linux")(
  "recovers a previous boot only with a matching local host and initial namespaces",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "spur-review-reboot-lock-"));
    try {
      await compileLockFixture(directory);
      const entry = join(directory, "reboot.js");
      await writeFile(
        entry,
        String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const directory = process.argv[2];
const lock = join(directory, "code.json.lock");
const machineFile = join(directory, "machine-id-fixture");
const bootFile = "/proc/sys/kernel/random/boot_id";
const oldBoot = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const newBoot = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
fs.writeFileSync(machineFile, "a".repeat(32), { mode: 0o444 });

let boot = oldBoot;
let netNamespace = "net:[4026531833]";
let local = true;
let sameVolume = true;
let identityFd;
const { openSync, fstatSync, closeSync, readFileSync, statSync } = fs;
fs.openSync = (path, ...args) => {
  if (path !== "/etc/machine-id") return openSync(path, ...args);
  identityFd = openSync(machineFile, ...args);
  return identityFd;
};
fs.fstatSync = (fd, ...args) => {
  const stat = fstatSync(fd, ...args);
  if (fd === identityFd) stat.uid = 0n;
  return stat;
};
fs.closeSync = (fd) => {
  if (fd === identityFd) identityFd = undefined;
  return closeSync(fd);
};
fs.readFileSync = (path, ...args) => path === bootFile ? boot : readFileSync(path, ...args);
fs.readlinkSync = (path) => path.endsWith("/pid") ? "pid:[4026531836]" : netNamespace;
fs.statfsSync = (path) => ({ type: path === bootFile ? 0x9fa0 : local ? 0xef53 : 0x6969 });
fs.statSync = (path, ...args) => {
  const stat = statSync(path, ...args);
  if (path === directory && !sameVolume) stat.dev += 1n;
  return stat;
};
syncBuiltinESMExports();

const { acquireReviewReceiptLock } = await import("./review-receipt-lock.js");
await acquireReviewReceiptLock(lock);
const prior = JSON.parse(readFileSync(lock, "utf8"));
assert.match(prior.host, /^[a-f\d]{64}$/);
const held = () => assert.rejects(acquireReviewReceiptLock(lock), /attempt-locked/);
await held();
boot = newBoot;
const replace = (record) => fs.writeFileSync(lock, JSON.stringify(record));
replace({ ...prior, version: 1 });
await held();
replace({ ...prior, host: null });
await held();
replace({ ...prior, host: "f".repeat(64) });
await held();
replace({ ...prior, scope: prior.scope.replace("net:[4026531833]", "net:[42]") });
await held();
replace(prior);
netNamespace = "net:[42]";
await held();
netNamespace = "net:[4026531833]";
local = false;
await held();
local = true;
sameVolume = false;
await held();
sameVolume = true;

// The PID can already belong to a live process after reboot.
assert.equal(prior.pid, process.pid);
const release = await acquireReviewReceiptLock(lock);
assert.equal(JSON.parse(readFileSync(lock, "utf8")).scope, prior.scope.replace(oldBoot, newBoot));
release();
assert.equal(fs.existsSync(lock), false);
`,
      );
      await promisify(execFile)(process.execPath, [entry, directory], { env: {}, timeout: 5_000 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  10_000,
);
