#!/usr/bin/env python3
"""Run Quality's root tests under one private host lease."""

import fcntl
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time


def open_lock():
    directory = os.open(Path.home(), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise RuntimeError("unsafe Quality lock home")
        for name in (".cache", "spur", "ci-quality"):
            try:
                os.mkdir(name, 0o700, dir_fd=directory)
            except FileExistsError:
                pass
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                            dir_fd=directory)
            os.close(directory)
            directory = child
            info = os.fstat(directory)
            if info.st_uid != os.getuid() or info.st_mode & 0o022:
                raise RuntimeError("unsafe Quality lock directory")
        descriptor = os.open("test.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW |
                             os.O_NONBLOCK, 0o600, dir_fd=directory)
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_nlink != 1):
            os.close(descriptor)
            raise RuntimeError("unsafe Quality lock file")
        return descriptor
    finally:
        os.close(directory)


def live_group(group):
    # killpg(group, 0) also sees orphan zombies, which cannot execute tests.
    for entry in Path("/proc").iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            fields = (entry / "stat").read_text().rsplit(")", 1)[1].split()
        except (FileNotFoundError, ProcessLookupError):
            continue
        if int(fields[2]) == group:
            threads = int(fields[17])
            if threads < 1:
                raise ValueError("invalid Quality process thread count")
            if fields[0] not in ("Z", "X") or threads > 1:
                return True
    return False


def stop_group(child):
    barrier = False

    def finished():
        nonlocal barrier
        if not barrier:
            try:
                # WNOWAIT reserves this group identity. KILL closes future forks;
                # an empty proc snapshot before this syscall cannot prove cleanup.
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            barrier = True
        if live_group(child.pid):
            return False
        child.wait(timeout=1)
        return True

    try:
        os.killpg(child.pid, signal.SIGTERM)
    except OSError:
        pass
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        try:
            if not live_group(child.pid):
                break
        except Exception:
            break
        time.sleep(0.02)
    deadline = time.monotonic() + 3
    while True:
        try:
            if finished():
                return
        except Exception:
            break
        if time.monotonic() >= deadline:
            break
        time.sleep(0.02)
    try:
        print("Quality cleanup unresolved; retaining host lease", file=sys.stderr, flush=True)
    except OSError:
        pass
    while True:
        try:
            if finished():
                return
        except Exception:
            pass
        time.sleep(1)


def main():
    canceled = 0

    def cancel(signum, _frame):
        nonlocal canceled
        if not canceled:
            canceled = signum

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, cancel)
    descriptor = open_lock()
    child = None
    waiting = False
    try:
        while not canceled:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if not waiting:
                    print("Waiting for Quality host lease", file=sys.stderr, flush=True)
                    waiting = True
                time.sleep(0.05)
        if canceled:
            return 128 + canceled
        # Handlers only record state: signals during Popen cannot lose ownership.
        child = subprocess.Popen(["node", str(Path(__file__).with_name("ci-quality-suites.mjs"))],
                                 close_fds=True,
                                 start_new_session=True)
        # Leave the exited leader waitable until cleanup: its reserved PID also
        # prevents the owned process-group number being recycled before signaling.
        while not canceled and os.waitid(os.P_PID, child.pid,
                                         os.WEXITED | os.WNOHANG | os.WNOWAIT) is None:
            time.sleep(0.05)
    finally:
        if child is not None:
            stop_group(child)
        os.close(descriptor)
    result = child.returncode
    return 128 + canceled if canceled else (128 - result if result < 0 else result)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(f"Quality host lease failed: {error}", file=sys.stderr)
        sys.exit(1)
