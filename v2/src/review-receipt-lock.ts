import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { object, ReviewAppError } from "./github-app.js";

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

const procFs = 0x9fa0;
const sysFs = 0x62656572;
const bootIdPath = "/proc/sys/kernel/random/boot_id";
const mountInfoPath = "/proc/self/mountinfo";
// Initial namespace inode numbers from Linux uapi/linux/nsfs.h.
const initialNamespaces = "pid:[4026531836]:net:[4026531833]";
const localFileSystems = new Set([0xef53, 0x58465342, 0x9123683e]); // ext, XFS, Btrfs
const bootIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface RecoveryScope {
  scope: string;
  boot: string;
  host: string | null;
  device: bigint | null;
}

function mountedBlockDevice(fd: number, device: bigint): string | null {
  const fdInfo = `/proc/self/fdinfo/${fd}`;
  if (statfsSync(fdInfo).type !== procFs || statfsSync(mountInfoPath).type !== procFs) return null;
  const mountId = readFileSync(fdInfo, "utf8").match(/^mnt_id:[ \t]+(\d+)$/m)?.[1];
  if (!mountId) return null;
  const mounts = readFileSync(mountInfoPath, "utf8")
    .split("\n")
    .filter((line) => line.startsWith(`${mountId} `));
  if (mounts.length !== 1) return null;
  const [mount, filesystem] = mounts[0]?.split(" - ") ?? [];
  const [type, , options] = filesystem?.split(" ") ?? [];
  // Btrfs and stacked devices cannot establish single-disk custody here.
  if (!type || !["ext2", "ext3", "ext4", "xfs"].includes(type) || !options) return null;
  if (/(?:^|,)(?:journal_dev|journal_path|logdev|rtdev)=/.test(options)) return null;
  // Linux dev_t encoding (gnu_dev_major and gnu_dev_minor).
  const major = ((device >> 8n) & 0xfffn) | ((device >> 32n) & ~0xfffn);
  const minor = (device & 0xffn) | ((device >> 12n) & 0xffffff00n);
  const number = `${major}:${minor}`;
  return mount?.split(" ")[2] === number ? number : null;
}

function attachedDisk(device: string | null): { path: string; transport: "ata" | "nvme" } | null {
  if (!device) return null;
  const blockPath = `/sys/dev/block/${device}`;
  if (statfsSync(blockPath).type !== sysFs) return null;
  const path = realpathSync(blockPath);
  if (readFileSync(join(path, "dev"), "utf8").trim() !== device) return null;
  const ata = path.match(
    /^(\/sys\/devices\/pci[\da-f]{4}:[\da-f]{2}(?:\/[\da-f]{4}:[\da-f]{2}:[\da-f]{2}\.[0-7])+\/ata\d+\/host\d+\/target\d+:\d+:\d+\/\d+:\d+:\d+:\d+\/block\/(sd[a-z]+))(?:\/\2[1-9]\d*)?$/,
  );
  if (ata?.[1]) return { path: ata[1], transport: "ata" };
  const nvme = path.match(
    /^(\/sys\/devices\/pci[\da-f]{4}:[\da-f]{2}(?:\/[\da-f]{4}:[\da-f]{2}:[\da-f]{2}\.[0-7])+\/nvme\/nvme\d+\/(nvme\d+n\d+))(?:\/\2p[1-9]\d*)?$/,
  );
  if (nvme?.[1] && readFileSync(join(dirname(nvme[1]), "transport"), "utf8").trim() === "pcie")
    return { path: nvme[1], transport: "nvme" };
  return null;
}

function hostProof(directory: string, namespaces: string): { host: string; device: bigint } | null {
  if (namespaces !== initialNamespaces) return null;
  try {
    const fd = openSync(
      "/etc/machine-id",
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.uid !== 0n || (stat.mode & 0o022n) !== 0n || stat.size > 128n)
        return null;
      const id = readFileSync(fd, "utf8").trim();
      if (!/^[0-9a-f]{32}$/.test(id) || /^0+$/.test(id)) return null;
      const receiptFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        const { dev: device } = fstatSync(receiptFd, { bigint: true });
        if (!localFileSystems.has(statfsSync(`/proc/self/fd/${receiptFd}`).type)) return null;
        // Qualify both devices on separate volumes. Neither the filesystem
        // name nor a /dev mount source establishes local custody.
        if (stat.dev !== device) {
          const osDisk = attachedDisk(mountedBlockDevice(fd, stat.dev));
          const receiptDisk = attachedDisk(mountedBlockDevice(receiptFd, device));
          // PCIe NVMe may be a shared cloud volume. Extend its OS-volume
          // custody to partitions on that same disk only.
          if (
            !osDisk ||
            !receiptDisk ||
            (receiptDisk.transport === "nvme" && receiptDisk.path !== osDisk.path)
          )
            return null;
        }
        return {
          host: createHash("sha256").update(`Spur receipt host\0${id}:${stat.ino}`).digest("hex"),
          device,
        };
      } finally {
        closeSync(receiptFd);
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function recoveryScope(directory: string): RecoveryScope | null {
  if (process.platform !== "linux") return null;
  try {
    if (statfsSync(bootIdPath).type !== procFs) return null;
    const boot = readFileSync(bootIdPath, "utf8").trim();
    if (!bootIdPattern.test(boot)) return null;
    const namespaces = [readlinkSync("/proc/self/ns/pid"), readlinkSync("/proc/self/ns/net")].join(
      ":",
    );
    const proof = hostProof(directory, namespaces);
    return {
      scope: `${boot}:${namespaces}`,
      boot,
      host: proof?.host ?? null,
      device: proof?.device ?? null,
    };
  } catch {
    return null;
  }
}

function exited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, "ESRCH");
  }
}

async function recoveryMutex(device: bigint, inode: bigint): Promise<() => Promise<void>> {
  const key = createHash("sha256").update(`${device}:${inode}`).digest("hex");
  const server = createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen("\0spur-review-lock-" + key, resolve);
    });
  } catch {
    throw new ReviewAppError("attempt-locked");
  }
  return () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
}

async function reconcileInterruptedLock(file: string, scope: RecoveryScope | null): Promise<void> {
  if (!scope) throw new ReviewAppError("attempt-locked");
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new ReviewAppError("attempt-locked");
  }
  try {
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.size > 1024n) throw new ReviewAppError("attempt-locked");
    const owner = object(JSON.parse(readFileSync(fd, "utf8")) as unknown);
    const pid = owner.pid;
    if (
      (owner.version !== 1 && owner.version !== 2) ||
      (owner.version === 2 &&
        owner.host !== null &&
        (typeof owner.host !== "string" || !/^[0-9a-f]{64}$/.test(owner.host))) ||
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      pid > 0x7fffffff
    )
      throw new ReviewAppError("attempt-locked");
    const ownerBoot = typeof owner.scope === "string" ? owner.scope.slice(0, 36) : "";
    const pastBoot =
      owner.version === 2 &&
      scope.host !== null &&
      scope.device === held.dev &&
      owner.host === scope.host &&
      bootIdPattern.test(ownerBoot) &&
      owner.scope === `${ownerBoot}:${initialNamespaces}` &&
      ownerBoot !== scope.boot;
    const sameScope =
      owner.scope === scope.scope &&
      (owner.version === 1 || owner.host === null || owner.host === scope.host);
    const abandoned = () => pastBoot || (sameScope && exited(pid));
    if (!abandoned()) throw new ReviewAppError("attempt-locked");

    // The held descriptor prevents inode reuse. Serialize reaping the inode
    // across aliases, even if contenders opened it through different paths.
    // The kernel releases the mutex if a reaper dies.
    const unlock = await recoveryMutex(held.dev, held.ino);
    try {
      const current = lstatSync(file, { bigint: true });
      if (current.dev !== held.dev || current.ino !== held.ino || !abandoned())
        throw new ReviewAppError("attempt-locked");
      unlinkSync(file);
    } finally {
      await unlock();
    }
  } catch {
    throw new ReviewAppError("attempt-locked");
  } finally {
    closeSync(fd);
  }
}

export async function acquireReviewReceiptLock(
  file: string,
  options?: { requireRebootCustody: true },
): Promise<() => void> {
  const directory = dirname(file);
  const scope = recoveryScope(directory);
  const stage = mkdtempSync(join(directory, ".review-lock-"));
  const record = join(stage, "owner");
  try {
    const fd = openSync(record, "wx", 0o600);
    let owned: BigIntStats;
    try {
      owned = fstatSync(fd, { bigint: true });
      const host = scope?.device === owned.dev ? scope.host : null;
      if (options?.requireRebootCustody && host === null)
        throw new ReviewAppError(
          "receipt-reboot-custody-unproven",
          "New assessment corrections require a receipt filesystem with proven reboot recovery. Ask the operator to verify receipt storage before starting a new attempt.",
        );
      writeFileSync(
        fd,
        JSON.stringify({
          version: 2,
          pid: process.pid,
          scope: scope?.scope ?? null,
          host,
        }),
        { flush: true },
      );
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(record, file);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw new ReviewAppError("attempt-locked");
      await reconcileInterruptedLock(file, scope);
      try {
        linkSync(record, file);
      } catch {
        throw new ReviewAppError("attempt-locked");
      }
    }
    return () => {
      try {
        const current = lstatSync(file, { bigint: true });
        if (current.dev !== owned.dev || current.ino !== owned.ino)
          throw new ReviewAppError("attempt-locked");
        unlinkSync(file);
      } catch {
        throw new ReviewAppError("receipt-lock-cleanup");
      }
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
