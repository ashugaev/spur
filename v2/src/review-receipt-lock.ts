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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { object, ReviewAppError } from "./github-app.js";

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function recoveryScope(): string | null {
  if (process.platform !== "linux") return null;
  try {
    // Death probes and the abstract socket must see the same process and
    // network namespaces. Another boot or namespace cannot prove death.
    return [
      readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      readlinkSync("/proc/self/ns/pid"),
      readlinkSync("/proc/self/ns/net"),
    ].join(":");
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

async function reconcileInterruptedLock(file: string, scope: string | null): Promise<void> {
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
      owner.version !== 1 ||
      owner.scope !== scope ||
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      pid > 0x7fffffff ||
      !exited(pid)
    )
      throw new ReviewAppError("attempt-locked");

    // The held descriptor prevents inode reuse. Serialize reaping the inode
    // across aliases, even if contenders opened it through different paths.
    // The kernel releases the mutex if a reaper dies.
    const unlock = await recoveryMutex(held.dev, held.ino);
    try {
      const current = lstatSync(file, { bigint: true });
      if (current.dev !== held.dev || current.ino !== held.ino || !exited(pid))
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
  const scope = recoveryScope();
  const stage = mkdtempSync(join(dirname(file), ".review-lock-"));
  const record = join(stage, "owner");
  try {
    writeFileSync(record, JSON.stringify({ version: 1, pid: process.pid, scope }), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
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
