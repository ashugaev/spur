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
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { object, ReviewAppError } from "./github-app.js";

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

const procFs = 0x9fa0;
const bootIdPath = "/proc/sys/kernel/random/boot_id";
// Initial namespace inode numbers from Linux uapi/linux/nsfs.h.
const initialNamespaces = "pid:[4026531836]:net:[4026531833]";
const localFileSystems = new Set([0xef53, 0x58465342, 0x9123683e]); // ext, XFS, Btrfs
const bootIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface RecoveryScope {
  scope: string;
  boot: string;
  host: string | null;
}

function hostProof(directory: string, namespaces: string): string | null {
  if (namespaces !== initialNamespaces) return null;
  try {
    const fd = openSync(
      "/etc/machine-id",
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd, { bigint: true });
      // Establish a local OS-volume receipt. Shared or unrecognized mounts
      // cannot prove that a matching machine ID has exclusive ownership.
      if (
        !stat.isFile() ||
        stat.uid !== 0n ||
        (stat.mode & 0o022n) !== 0n ||
        stat.size > 128n ||
        stat.dev !== statSync(directory, { bigint: true }).dev ||
        !localFileSystems.has(statfsSync(directory).type)
      )
        return null;
      const id = readFileSync(fd, "utf8").trim();
      if (!/^[0-9a-f]{32}$/.test(id) || /^0+$/.test(id)) return null;
      return createHash("sha256").update(`Spur receipt host\0${id}:${stat.ino}`).digest("hex");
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
    return { scope: `${boot}:${namespaces}`, boot, host: hostProof(directory, namespaces) };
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

export async function acquireReviewReceiptLock(file: string): Promise<() => void> {
  const directory = dirname(file);
  const scope = recoveryScope(directory);
  const stage = mkdtempSync(join(directory, ".review-lock-"));
  const record = join(stage, "owner");
  try {
    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        pid: process.pid,
        scope: scope?.scope ?? null,
        host: scope?.host ?? null,
      }),
      { mode: 0o600, flag: "wx", flush: true },
    );
    const owned = lstatSync(record, { bigint: true });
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
