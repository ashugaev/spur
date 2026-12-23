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
  "recovers prior-boot locks on proven local filesystems only",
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
const mountInfo = "/proc/self/mountinfo";
const oldBoot = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const newBoot = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const firstAta = "/sys/devices/pci0000:00/0000:00:17.0/ata1/host0/target0:0:0/0:0:0:0/block/sda";
const secondAta = "/sys/devices/pci0000:00/0000:00:17.0/ata2/host1/target1:0:0/1:0:0:0/block/sdb";
const nvme = "/sys/devices/pci0000:00/0000:00:02.0/nvme/nvme0/nvme0n1";
const blockPaths = new Map([["8:1", firstAta + "/sda1"]]);
fs.writeFileSync(machineFile, "a".repeat(32), { mode: 0o444 });

let boot = oldBoot;
let netNamespace = "net:[4026531833]";
let local = true;
let fsType = "ext4";
let options = "rw";
let machineDevice = 0x801n;
let machineBlock = "8:1";
let receiptDevice = 0x801n;
let receiptBlock = "8:1";
let mountedDevice;
let heldDevice;
let stagedDevice;
let nvmeTransport = "pcie";
let identityFd;
let heldFd;
let stagedFd;
const { openSync, fstatSync, closeSync, readFileSync, lstatSync, realpathSync } = fs;
fs.openSync = (path, ...args) => {
  const fd = openSync(path === "/etc/machine-id" ? machineFile : path, ...args);
  if (path === "/etc/machine-id") identityFd = fd;
  if (path === lock) heldFd = fd;
  if (String(path).endsWith("/owner")) stagedFd = fd;
  return fd;
};
fs.fstatSync = (fd, ...args) => {
  const stat = fstatSync(fd, ...args);
  if (typeof stat.dev !== "bigint") return stat;
  if (fd === identityFd) {
    stat.uid = 0n;
    stat.dev = machineDevice;
  } else {
    stat.dev = (fd === heldFd ? heldDevice : fd === stagedFd ? stagedDevice : undefined) ?? receiptDevice;
  }
  return stat;
};
fs.closeSync = (fd) => {
  if (fd === identityFd) identityFd = undefined;
  if (fd === heldFd) heldFd = undefined;
  if (fd === stagedFd) stagedFd = undefined;
  return closeSync(fd);
};
fs.readFileSync = (path, ...args) => {
  if (path === bootFile) return boot;
  if (path === mountInfo) return [
    "12 1 " + machineBlock + " / / rw shared:2 - ext4 /dev/ignored rw",
    "13 12 " + (mountedDevice ?? receiptBlock) + " / /state rw shared:3 - " + fsType + " /dev/ignored " + options,
  ].join("\n");
  if (typeof path === "string" && path.startsWith("/proc/self/fdinfo/"))
    return "mnt_id:\t" + (Number(path.split("/").at(-1)) === identityFd ? "12" : "13") + "\n";
  if (path === nvme.slice(0, nvme.lastIndexOf("/")) + "/transport") return nvmeTransport;
  for (const [device, blockPath] of blockPaths) {
    if (path === blockPath + "/dev") return device;
  }
  return readFileSync(path, ...args);
};
fs.readlinkSync = (path) => path.endsWith("/pid") ? "pid:[4026531836]" : netNamespace;
fs.realpathSync = (path, ...args) =>
  blockPaths.get(String(path).slice("/sys/dev/block/".length)) ?? realpathSync(path, ...args);
fs.statfsSync = (path) => ({
  type: path === bootFile || path === mountInfo || path.startsWith("/proc/self/fdinfo/") ? 0x9fa0 :
    path.startsWith("/sys/dev/block/") ? 0x62656572 : local ? 0xef53 : 0x6969,
});
fs.lstatSync = (path, ...args) => {
  const stat = lstatSync(path, ...args);
  if (typeof stat.dev === "bigint" && String(path).startsWith(directory))
    stat.dev = stagedDevice ?? receiptDevice;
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
receiptDevice = 0x802n;
receiptBlock = "8:2";
await held();
receiptDevice = 0x801n;
receiptBlock = "8:1";

// The PID can already belong to a live process after reboot.
assert.equal(prior.pid, process.pid);
const release = await acquireReviewReceiptLock(lock);
assert.equal(JSON.parse(readFileSync(lock, "utf8")).scope, prior.scope.replace(oldBoot, newBoot));
release();
assert.equal(fs.existsSync(lock), false);

// A separate PCIe NVMe namespace can be shared outside this host.
receiptDevice = 0x10301n;
receiptBlock = "259:1";
blockPaths.set(receiptBlock, nvme + "/nvme0n1p1");
boot = oldBoot;
const releaseShared = await acquireReviewReceiptLock(lock);
const shared = JSON.parse(readFileSync(lock, "utf8"));
assert.equal(shared.host, null);
boot = newBoot;
replace({ ...shared, host: prior.host });
await held();
releaseShared();

for (const [osDevice, osNumber, osPath, device, number, path] of [
  [0x801n, "8:1", firstAta + "/sda1", 0x802n, "8:2", firstAta + "/sda2"],
  [0x801n, "8:1", firstAta + "/sda1", 0x811n, "8:17", secondAta + "/sdb1"],
  [0x10301n, "259:1", nvme + "/nvme0n1p1", 0x10302n, "259:2", nvme + "/nvme0n1p2"],
]) {
  machineDevice = osDevice;
  machineBlock = osNumber;
  receiptDevice = device;
  receiptBlock = number;
  blockPaths.set(osNumber, osPath);
  blockPaths.set(number, path);
  boot = oldBoot;
  stagedDevice = 0x812n;
  const releaseMismatched = await acquireReviewReceiptLock(lock);
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).host, null);
  releaseMismatched();
  stagedDevice = undefined;
  await acquireReviewReceiptLock(lock);
  const priorOnVolume = JSON.parse(readFileSync(lock, "utf8"));
  assert.equal(priorOnVolume.host, prior.host);
  await held();
  boot = newBoot;

  replace({ ...priorOnVolume, host: null });
  await held();
  replace(priorOnVolume);
  mountedDevice = "8:42";
  await held();
  mountedDevice = undefined;
  fsType = "btrfs";
  await held();
  fsType = "ext4";
  options = "rw,journal_dev=4";
  await held();
  options = "rw";
  heldDevice = 0x812n;
  await held();
  heldDevice = undefined;
  blockPaths.set(number, "/sys/devices/virtual/block/dm-0");
  await held();
  blockPaths.set(number, path);
  blockPaths.set(osNumber, "/sys/devices/platform/host0/session1/target0:0:0/0:0:0:0/block/sda/sda1");
  await held();
  blockPaths.set(osNumber, osPath);
  if (number === "259:2") {
    nvmeTransport = "tcp";
    await held();
    nvmeTransport = "pcie";
  }

  const releaseOnVolume = await acquireReviewReceiptLock(lock);
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).scope, priorOnVolume.scope.replace(oldBoot, newBoot));
  releaseOnVolume();
  assert.equal(fs.existsSync(lock), false);
}
`,
      );
      await promisify(execFile)(process.execPath, [entry, directory], { env: {}, timeout: 5_000 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  10_000,
);
