#!/usr/bin/env python3
"""Hermetic Quality lease checks; never execute the real suite runner."""

import json
import os
from pathlib import Path
import runpy
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / "scripts/ci-quality-test.py"
STUB = r'''#!/usr/bin/env python3
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

root = Path.cwd()
assert len(sys.argv) == 2 and Path(sys.argv[1]).name == "ci-quality-suites.mjs"
if (root / "must-be-dead").exists():
    for pid in (root / "must-be-dead").read_text().split():
        try:
            state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            assert state in ("Z", "X"), f"previous owner {pid} still live"
        except FileNotFoundError:
            pass
lock = Path.home() / ".cache/spur/ci-quality/test.lock"
for fd in Path("/proc/self/fd").iterdir():
    try:
        assert fd.resolve() != lock
    except FileNotFoundError:
        pass
(root / "entered").write_text(str(os.getpid()))
mode = (root / "mode").read_text()
if mode == "fork-race":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    member = os.fork()
    if member == 0:
        (root / "member-ready").touch()
        while not (root / "fork").exists():
            time.sleep(0.01)
        late = os.fork()
        if late == 0:
            (root / "late").write_text(str(os.getpid()))
            (root / "late-ready").touch()
            time.sleep(25)
            os._exit(0)
        while not (root / "late-ready").exists():
            time.sleep(0.01)
        os._exit(0)
    (root / "member").write_text(str(member))
if mode in ("child", "resistant", "detached", "zombie"):
    code = "import signal,time; "
    if mode == "resistant":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        code += "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
    code += "time.sleep(0)" if mode == "zombie" else "time.sleep(25)"
    child = subprocess.Popen([sys.executable, "-c", code],
                             start_new_session=mode == "detached")
    (root / "child").write_text(str(child.pid))
while not (root / "release").exists():
    time.sleep(0.01)
sys.exit(23 if mode == "fail" else 0)
'''


class QualityHostLock(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.home = self.root / "home"
        self.home.mkdir(mode=0o700)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        stub = self.bin / "node"
        stub.write_text(STUB)
        stub.chmod(0o700)
        self.env = dict(os.environ, HOME=str(self.home),
                        PYTHONDONTWRITEBYTECODE="1",
                        PATH=f"{self.bin}:{Path(sys.executable).parent}:/usr/bin:/bin")
        self.jobs = []

    def tearDown(self):
        for process, cwd in self.jobs:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=2)
            for name in ("entered", "child"):
                if (cwd / name).exists():
                    pid = int((cwd / name).read_text())
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            process.stderr.close()
        self.temp.cleanup()

    def wait_for(self, predicate, timeout=5):
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() > deadline:
                self.fail("fixture handshake timed out")
            time.sleep(0.01)

    def start(self, name, mode="hold", helper=HELPER):
        cwd = self.root / name
        cwd.mkdir()
        (cwd / "mode").write_text(mode)
        process = subprocess.Popen([sys.executable, str(helper)], cwd=cwd,
                                   env=self.env, stderr=subprocess.PIPE,
                                   text=True, start_new_session=True)
        self.jobs.append((process, cwd))
        return process, cwd

    def entered(self, cwd):
        self.wait_for(lambda: (cwd / "entered").exists())

    def release(self, cwd):
        (cwd / "release").touch()

    def result(self, process, expected=0):
        actual = process.wait(timeout=5)
        if actual != expected:
            os.set_blocking(process.stderr.fileno(), False)
            try:
                diagnostic = os.read(process.stderr.fileno(), 4096).decode(errors="replace")
            except BlockingIOError:
                diagnostic = ""
            self.fail(f"exit {actual}, expected {expected}: {diagnostic}")

    def queued(self, process, cwd):
        self.assertTrue(select.select([process.stderr], [], [], 5)[0],
                        "contender never reported lock contention")
        self.assertEqual(process.stderr.readline(), "Waiting for Quality host lease\n")
        self.assertIsNone(process.poll())
        self.assertFalse((cwd / "entered").exists())

    @property
    def lock(self):
        return self.home / ".cache/spur/ci-quality/test.lock"

    def live(self, pid):
        try:
            return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] not in ("Z", "X")
        except (FileNotFoundError, ProcessLookupError):
            return False

    def test_retains_waiter_status_and_inode(self):
        first, a = self.start("installation-a", "fail")
        self.entered(a)
        identity = (self.lock.stat().st_dev, self.lock.stat().st_ino)
        second, b = self.start("installation-b")
        self.queued(second, b)
        self.release(a)
        self.result(first, 23)
        self.entered(b)
        self.assertFalse(self.live(int((a / "entered").read_text())))
        self.release(b)
        self.result(second)
        self.assertEqual(identity, (self.lock.stat().st_dev, self.lock.stat().st_ino))
        self.assertEqual(self.lock.stat().st_mode & 0o777, 0o600)

    def test_parent_only_cancel_stops_group_before_waiter(self):
        for mode in ("child", "resistant"):
            with self.subTest(mode=mode):
                first, a = self.start(f"holder-{mode}", mode)
                self.entered(a)
                self.wait_for(lambda: (a / "child").exists())
                pid = int((a / "child").read_text())
                # Child readiness includes installing its TERM handler.
                if mode == "resistant":
                    self.wait_for(lambda: int(Path(f"/proc/{pid}/status").read_text().split("SigIgn:\t")[1].split()[0], 16) & (1 << (signal.SIGTERM - 1)))
                second, b = self.start(f"waiter-{mode}")
                self.queued(second, b)
                (b / "must-be-dead").write_text(f"{pid} {(a / 'entered').read_text()}")
                started = time.monotonic()
                first.terminate()
                if mode == "resistant":
                    time.sleep(0.1)
                    first.send_signal(signal.SIGHUP)
                    first.send_signal(signal.SIGINT)
                self.result(first, 128 + signal.SIGTERM)
                self.assertLess(time.monotonic() - started, 5)
                self.entered(b)
                self.assertFalse(self.live(pid))
                self.assertFalse(self.live(int((a / "entered").read_text())))
                self.release(b)
                self.result(second)

    def test_canceled_waiter_leaves_holder_and_third(self):
        first, a = self.start("holder")
        self.entered(a)
        second, b = self.start("canceled-waiter")
        self.queued(second, b)
        second.terminate()
        self.result(second, 128 + signal.SIGTERM)
        self.assertTrue(self.live(int((a / "entered").read_text())))
        third, c = self.start("retained-waiter")
        self.queued(third, c)
        self.release(a)
        self.result(first)
        self.entered(c)
        self.release(c)
        self.result(third)
        self.assertFalse((b / "entered").exists())

    def test_detached_descendant_has_no_lease(self):
        first, a = self.start("detached", "detached")
        self.entered(a)
        self.wait_for(lambda: (a / "child").exists())
        pid = int((a / "child").read_text())
        self.release(a)
        self.result(first)
        self.assertTrue(self.live(pid))
        for descriptor in Path(f"/proc/{pid}/fd").iterdir():
            self.assertNotEqual(descriptor.resolve(), self.lock)
        second, b = self.start("next")
        self.entered(b)
        self.release(b)
        self.result(second)

    def test_mismatch_diagnostic_does_not_wait_for_detached_stderr(self):
        wrapper = self.root / "diagnostic.py"
        wrapper.write_text(
            "import runpy, sys\n"
            "print('fixture mismatch', file=sys.stderr, flush=True)\n"
            f"runpy.run_path({str(HELPER)!r}, run_name='__main__')\n")
        process, cwd = self.start("mismatch", "detached", helper=wrapper)
        self.entered(cwd)
        self.wait_for(lambda: (cwd / "child").exists())
        pid = int((cwd / "child").read_text())
        self.addCleanup(lambda: self.wait_for(lambda: not self.live(pid)))
        self.assertEqual(os.readlink(f"/proc/{pid}/fd/2"),
                         os.readlink(f"/proc/self/fd/{process.stderr.fileno()}"))
        self.release(cwd)
        process.wait(timeout=5)
        started = time.monotonic()
        with self.assertRaisesRegex(AssertionError, "exit 0, expected 23: fixture mismatch"):
            self.result(process, 23)
        self.assertLess(time.monotonic() - started, 1)
        self.assertTrue(self.live(pid))

    def test_normal_leader_exit_cleans_leftover_child(self):
        first, a = self.start("leftover", "child")
        self.entered(a)
        self.wait_for(lambda: (a / "child").exists())
        pid = int((a / "child").read_text())
        self.release(a)
        self.result(first)
        self.assertFalse(self.live(pid))

    def test_orphan_zombie_does_not_retain_lease(self):
        first, a = self.start("zombie-holder", "zombie")
        self.entered(a)
        self.wait_for(lambda: (a / "child").exists())
        pid = int((a / "child").read_text())
        self.wait_for(lambda: Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z")
        second, b = self.start("after-zombie")
        self.queued(second, b)
        first.terminate()
        self.result(first, 128 + signal.SIGTERM)
        self.entered(b)
        self.assertFalse(self.live(pid))
        self.release(b)
        self.result(second)

    def test_unsafe_paths_fail_before_command(self):
        for name in (".cache", "spur", "ci-quality", "test.lock"):
            with self.subTest(name=name):
                path = self.home
                for part in (".cache", "spur", "ci-quality", "test.lock"):
                    path = path / part
                    if part == name:
                        break
                    path.mkdir(mode=0o700, exist_ok=True)
                target = self.root / f"target-{name}"
                target.mkdir()
                path.symlink_to(target)
                process, cwd = self.start(f"unsafe-{name}")
                self.result(process, 1)
                self.assertFalse((cwd / "entered").exists())
                path.unlink()
        self.lock.mkdir()
        process, cwd = self.start("nonregular")
        self.result(process, 1)
        self.assertFalse((cwd / "entered").exists())

    def test_unsafe_permissions_fail_before_command(self):
        self.lock.parent.mkdir(parents=True)
        for path in (self.home / ".cache", self.home / ".cache/spur", self.lock.parent):
            path.chmod(0o700)
        self.lock.touch(mode=0o666)
        self.lock.chmod(0o666)
        process, cwd = self.start("permissions")
        self.result(process, 1)
        self.assertFalse((cwd / "entered").exists())

    def test_missing_fcntl_fails_closed(self):
        copy = self.root / "helper"
        copy.mkdir()
        (copy / "ci-quality-test.py").write_text(
            "import builtins, runpy\n"
            "original = builtins.__import__\n"
            "def unavailable(name, *args, **kwargs):\n"
            "    if name == 'fcntl':\n"
            "        raise ImportError('fixture unavailable')\n"
            "    return original(name, *args, **kwargs)\n"
            "builtins.__import__ = unavailable\n"
            f"runpy.run_path({str(HELPER)!r}, run_name='__main__')\n")
        process, cwd = self.start("no-fcntl", helper=copy / "ci-quality-test.py")
        self.result(process, 1)
        self.assertFalse((cwd / "entered").exists())

    def test_cancellation_during_spawn_keeps_owned_group(self):
        wrapper = self.root / "spawn-window.py"
        wrapper.write_text(
            "import os, runpy, signal, subprocess\n"
            "original = subprocess.Popen\n"
            "def spawn(*args, **kwargs):\n"
            "    child = original(*args, **kwargs)\n"
            "    os.kill(os.getpid(), signal.SIGTERM)\n"
            "    return child\n"
            "subprocess.Popen = spawn\n"
            f"runpy.run_path({str(HELPER)!r}, run_name='__main__')\n")
        process, cwd = self.start("spawn-window", helper=wrapper)
        self.result(process, 128 + signal.SIGTERM)
        next_process, next_cwd = self.start("after-spawn-window")
        self.entered(next_cwd)
        self.release(next_cwd)
        self.result(next_process)

    def test_unresolved_cleanup_retains_same_lease(self):
        for mode in ("live", "probe-error"):
            with self.subTest(mode=mode):
                wrapper = self.root / f"unresolved-{mode}.py"
                wrapper.write_text(
                    "import importlib.util\n"
                    "from pathlib import Path\n"
                    f"spec = importlib.util.spec_from_file_location('quality', {str(HELPER)!r})\n"
                    "quality = importlib.util.module_from_spec(spec)\n"
                    "spec.loader.exec_module(quality)\n"
                    "original = quality.live_group\n"
                    "def probe(group):\n"
                    "    live = original(group)\n"
                    "    if not live and Path('inject').exists():\n"
                    "        Path('injected').touch()\n"
                    f"        if {mode!r} == 'probe-error':\n"
                    "            raise OSError('fixture probe failure')\n"
                    "        return True\n"
                    "    return live\n"
                    "quality.live_group = probe\n"
                    "raise SystemExit(quality.main())\n")
                first, a = self.start(f"unresolved-holder-{mode}", helper=wrapper)
                self.entered(a)
                (a / "inject").touch()
                identity = (self.lock.stat().st_dev, self.lock.stat().st_ino)
                second, b = self.start(f"unresolved-waiter-{mode}")
                self.queued(second, b)
                started = time.monotonic()
                first.terminate()
                self.wait_for(lambda: (a / "injected").exists())
                self.assertTrue(select.select([first.stderr], [], [], 6)[0])
                self.assertEqual(first.stderr.readline(),
                                 "Quality cleanup unresolved; retaining host lease\n")
                self.wait_for(lambda: time.monotonic() - started > 4.2)
                self.assertIsNone(first.poll())
                self.assertEqual(Path(f"/proc/{(a / 'entered').read_text()}/stat").read_text().rsplit(")", 1)[1].split()[0], "Z")
                self.assertFalse((b / "entered").exists())
                self.assertEqual(identity, (self.lock.stat().st_dev, self.lock.stat().st_ino))
                first.send_signal(signal.SIGHUP)
                first.send_signal(signal.SIGTERM)
                self.assertFalse(select.select([first.stderr], [], [], 0)[0])
                (a / "inject").unlink()
                self.result(first, 128 + signal.SIGTERM)
                self.assertFalse(Path(f"/proc/{(a / 'entered').read_text()}").exists())
                self.entered(b)
                self.release(b)
                self.result(second)
                self.assertEqual(identity, (self.lock.stat().st_dev, self.lock.stat().st_ino))

    def test_workflow_boundary(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        self.assertEqual(workflow.count("python3 scripts/ci-quality-test.py"), 1)
        self.assertEqual(workflow.count("python3 tests/ci/test_quality_host_lock.py"), 1)
        self.assertEqual(workflow.count("python3 tests/ci/test_quality_suites.py"), 1)
        units = workflow.split("\n  quality-tests:\n", 1)[1].split("\n  quality-fixtures:\n", 1)[0]
        fixtures = workflow.split("\n  quality-fixtures:\n", 1)[1].split("\n  install-candidate:\n", 1)[0]
        self.assertIn("      - run: pnpm build\n      - run: python3 tests/ci/test_quality_host_lock.py\n      - run: python3 tests/ci/test_quality_suites.py\n      - run: python3 scripts/ci-quality-test.py\n", units)
        self.assertNotIn("Telegram call offline boundaries", units)
        self.assertIn("      - name: Telegram call offline boundaries", fixtures)
        for command in (
            '"$VOICE_TEST_VENV/bin/python" -m unittest discover -s scripts/telegram-call -p \'test_*.py\'',
            "pnpm test:deploy",
            "bash v2/test/npm-init.test.sh",
            "bash v2/test/install-and-restart.test.sh",
        ):
            self.assertIn(command, fixtures)
        self.assertNotIn("python3 scripts/ci-quality-test.py", fixtures)
        self.assertNotIn("      - run: pnpm test\n", workflow)

    def test_fork_during_cleanup_cannot_release_lease(self):
        wrapper = self.root / "fork-race.py"
        wrapper.write_text(
            "import json, os, runpy, signal, time\n"
            "from pathlib import Path\n"
            f"quality = runpy.run_path({str(HELPER)!r})\n"
            "root = Path.cwd()\n"
            "original_iterdir = Path.iterdir\n"
            "original_killpg = os.killpg\n"
            "original_close = os.close\n"
            "term_sent = False\n"
            "scheduled = False\n"
            "def state(pid):\n"
            "    try:\n"
            "        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0]\n"
            "    except FileNotFoundError:\n"
            "        return 'absent'\n"
            "    except Exception:\n"
            "        return 'unknown'\n"
            "def killpg(group, sig):\n"
            "    global term_sent\n"
            "    result = original_killpg(group, sig)\n"
            "    if sig == signal.SIGTERM:\n"
            "        term_sent = True\n"
            "    return result\n"
            "def iterdir(path):\n"
            "    global scheduled\n"
            "    snapshot = list(original_iterdir(path))\n"
            "    if str(path) == '/proc' and term_sent and not scheduled:\n"
            "        scheduled = True\n"
            "        (root / 'fork').touch()\n"
            "        deadline = time.monotonic() + 5\n"
            "        member = int((root / 'member').read_text())\n"
            "        while not (root / 'late-ready').exists() or state(member) not in ('Z', 'X', 'absent'):\n"
            "            if time.monotonic() > deadline:\n"
            "                raise RuntimeError('fork handshake timed out')\n"
            "            time.sleep(0.01)\n"
            "        late = int((root / 'late').read_text())\n"
            "        fields = Path(f'/proc/{late}/stat').read_text().rsplit(')', 1)[1].split()\n"
            "        (root / 'snapshot').write_text(json.dumps({'omitted': str(late) not in [p.name for p in snapshot], 'state': fields[0], 'group': int(fields[2])}))\n"
            "    return iter(snapshot)\n"
            "def close(fd):\n"
            "    try:\n"
            "        info = os.fstat(fd)\n"
            "        lock = Path.home() / '.cache/spur/ci-quality/test.lock'\n"
            "        expected = lock.stat()\n"
            "        if (info.st_dev, info.st_ino) == (expected.st_dev, expected.st_ino):\n"
            "            late = int((root / 'late').read_text())\n"
            "            observed = state(late)\n"
            "            with (root / 'lease-close').open('a') as receipt:\n"
            "                receipt.write(json.dumps({'state': observed, 'device': info.st_dev, 'inode': info.st_ino}) + '\\n')\n"
            "    except FileNotFoundError:\n"
            "        pass\n"
            "    finally:\n"
            "        original_close(fd)\n"
            "Path.iterdir = iterdir\n"
            "os.killpg = killpg\n"
            "os.close = close\n"
            "raise SystemExit(quality['main']())\n")
        first, a = self.start("fork-holder", "fork-race", helper=wrapper)
        try:
            self.entered(a)
            self.wait_for(lambda: (a / "member-ready").exists())
            second, b = self.start("fork-waiter")
            self.queued(second, b)
            identity = (self.lock.stat().st_dev, self.lock.stat().st_ino)
            self.release(a)
            self.result(first)
            late = int((a / "late").read_text())
            snapshot = json.loads((a / "snapshot").read_text())
            self.assertTrue(snapshot["omitted"])
            self.assertNotIn(snapshot["state"], ("Z", "X"))
            self.assertEqual(snapshot["group"], int((a / "entered").read_text()))
            observations = [json.loads(line) for line in (a / "lease-close").read_text().splitlines()]
            self.assertEqual(len(observations), 1)
            self.assertEqual((observations[0]["device"], observations[0]["inode"]), identity)
            print("fork cleanup receipt: " + json.dumps({"snapshot": snapshot, "close": observations,
                                                         "live_at_completion": self.live(late)}))
            self.assertIn(observations[0]["state"], ("absent", "Z", "X"), "owned member live at lease close")
            self.assertFalse(self.live(late), "owned member live at wrapper completion")
            self.entered(b)
            self.assertFalse(self.live(late))
            self.release(b)
            self.result(second)
        finally:
            for name in ("member", "late"):
                if (a / name).exists():
                    try:
                        os.kill(int((a / name).read_text()), signal.SIGKILL)
                    except ProcessLookupError:
                        pass

    def test_zombie_leader_with_threads_remains_live(self):
        probe = runpy.run_path(str(HELPER))["live_group"]
        proc = self.root / "proc"
        entry = proc / "123"
        entry.mkdir(parents=True)
        for state in ("Z", "X"):
            for threads in ("1", "2", "invalid", None):
                with self.subTest(state=state, threads=threads):
                    fields = [state, "1", "123"] + ["0"] * 14
                    if threads is not None:
                        fields.append(threads)
                    (entry / "stat").write_text("123 (fixture) " + " ".join(fields))
                    with patch.dict(probe.__globals__, Path=lambda _: proc):
                        if threads in ("invalid", None):
                            with self.assertRaises((ValueError, IndexError)):
                                probe(123)
                        else:
                            self.assertEqual(probe(123), threads == "2")


if __name__ == "__main__":
    unittest.main()
