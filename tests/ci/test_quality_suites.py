#!/usr/bin/env python3
"""Exercise the real suite runner with private, controlled pnpm children."""

import ctypes
import json
import os
from pathlib import Path
import shutil
import runpy
import signal
import subprocess
import sys
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[2]
RUNNER = ROOT / "scripts/ci-quality-suites.mjs"
WRAPPER = ROOT / "scripts/ci-quality-test.py"
LIVE_GROUP = runpy.run_path(str(WRAPPER))["live_group"]
PR_SET_CHILD_SUBREAPER = 36
PR_GET_CHILD_SUBREAPER = 37
STUB = r'''#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys
import time

root = Path(os.environ["QUALITY_SUITE_FIXTURE"])
name = Path(sys.argv[2]).name
receipt = root / f"entered-{name}.tmp"
receipt.write_text(json.dumps({
    "args": sys.argv[1:], "pid": os.getpid(), "group": os.getpgrp(),
    "parent": os.getppid(),
}))
receipt.rename(root / f"entered-{name}")
while not (root / f"release-{name}").exists():
    time.sleep(0.01)
(root / f"finished-{name}").touch()
sys.exit(23 if (root / f"fail-{name}").exists() else 0)
'''


class QualitySuites(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        stub = self.bin / "pnpm"
        stub.write_text(STUB)
        stub.chmod(0o700)
        self.node = shutil.which("node")
        self.assertIsNotNone(self.node, "Node is required to exercise the real runner")
        (self.bin / "node").symlink_to(self.node)
        self.home = self.root / "home"
        self.home.mkdir(mode=0o700)
        self.jobs = []
        # Adopt the nested runner if its wrapper dies, retaining waitable PID
        # identities until the fixture independently kills and reaps its groups.
        self.libc = ctypes.CDLL(None)
        self.previous_subreaper = ctypes.c_int()
        self.assertEqual(self.libc.prctl(PR_GET_CHILD_SUBREAPER,
                                        ctypes.byref(self.previous_subreaper), 0, 0, 0), 0)
        self.assertEqual(self.libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0), 0)

    def tearDown(self):
        try:
            self.cleanup_jobs()
        finally:
            self.temp.cleanup()
            self.assertEqual(self.libc.prctl(PR_SET_CHILD_SUBREAPER,
                                            self.previous_subreaper.value, 0, 0, 0), 0)

    def owned_children(self):
        children = []
        for entry in Path("/proc").iterdir():
            if not entry.name.isdecimal():
                continue
            try:
                fields = (entry / "stat").read_text().rsplit(")", 1)[1].split()
            except (FileNotFoundError, ProcessLookupError):
                continue
            if int(fields[1]) != os.getpid():
                continue
            pid, group = int(entry.name), int(fields[2])
            self.assertNotEqual(group, os.getpgrp())
            # WNOWAIT keeps each adopted child reserved through group cleanup.
            try:
                os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            except ChildProcessError:
                continue
            children.append((pid, group))
        return children

    def cleanup_jobs(self):
        try:
            for child in self.jobs:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=2)
        finally:
            # Wrapper stdout may still be held by orphaned suites; drain it only
            # after independently settling every adopted, identity-reserved group.
            deadline = time.monotonic() + 10
            while children := self.owned_children():
                groups = {group for _, group in children}
                for group in groups:
                    try:
                        os.killpg(group, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                while any(LIVE_GROUP(group) for group in groups):
                    if time.monotonic() >= deadline:
                        self.fail("owned suite group survived fixture cleanup")
                    time.sleep(0.01)
                for pid, _ in children:
                    os.waitpid(pid, 0)
            for child in self.jobs:
                child.communicate(timeout=2)
                for stream in (child.stdout, child.stderr):
                    stream.close()

    def start(self, name="run", missing_pnpm=False):
        directory = self.root / name
        directory.mkdir()
        env = dict(os.environ, HOME=str(self.home), QUALITY_SUITE_FIXTURE=str(directory),
                   PATH="" if missing_pnpm else
                   f"{self.bin}:{Path(sys.executable).parent}:/usr/bin:/bin")
        command = [self.node, str(RUNNER)] if missing_pnpm else [sys.executable, str(WRAPPER)]
        child = subprocess.Popen(command, env=env, cwd=ROOT,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 start_new_session=True)
        self.jobs.append(child)
        return child, directory

    def wait_for(self, predicate):
        deadline = time.monotonic() + 10
        while not predicate():
            if time.monotonic() >= deadline:
                self.fail("suite fixture did not reach its bounded barrier")
            time.sleep(0.01)

    def entered(self, directory):
        self.wait_for(lambda: all((directory / f"entered-{name}").exists()
                                 for name in ("web", "v2")))
        return {name: json.loads((directory / f"entered-{name}").read_text())
                for name in ("web", "v2")}

    def finish(self, child, expected):
        stdout, stderr = child.communicate(timeout=10)
        self.assertEqual(child.returncode, expected, (stdout, stderr))

    def stopped(self, pid):
        try:
            return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] in ("Z", "X")
        except FileNotFoundError:
            return True

    def test_runs_both_original_commands_concurrently_in_the_owned_group(self):
        package = json.loads((ROOT / "package.json").read_text())
        self.assertEqual(package["scripts"]["test"],
                         "pnpm --dir packages/web test && pnpm --dir v2 test")
        child, directory = self.start()
        entered = self.entered(directory)
        self.assertIsNone(child.poll())
        self.assertEqual(entered["web"]["args"], ["--dir", "packages/web", "test"])
        self.assertEqual(entered["v2"]["args"], ["--dir", "v2", "test"])
        for entry in entered.values():
            self.assertEqual(entry["group"], entry["parent"])
        self.assertEqual(entered["web"]["group"], entered["v2"]["group"])
        for name in ("web", "v2"):
            (directory / f"release-{name}").touch()
        self.finish(child, 0)

    def test_each_suite_failure_stays_red_and_waits_for_its_sibling(self):
        for failing, sibling in (("web", "v2"), ("v2", "web")):
            with self.subTest(failing=failing):
                child, directory = self.start(failing)
                self.entered(directory)
                (directory / f"fail-{failing}").touch()
                (directory / f"release-{failing}").touch()
                self.wait_for(lambda: (directory / f"finished-{failing}").exists())
                self.assertIsNone(child.poll(), "runner abandoned the other real suite")
                (directory / f"release-{sibling}").touch()
                self.finish(child, 23)

    def test_missing_pnpm_cannot_report_success(self):
        child, _ = self.start(missing_pnpm=True)
        self.finish(child, 1)

    def test_signaled_suite_stays_red_while_its_sibling_finishes(self):
        child, directory = self.start()
        entered = self.entered(directory)
        os.kill(entered["web"]["pid"], signal.SIGTERM)
        self.wait_for(lambda: self.stopped(entered["web"]["pid"]))
        self.assertIsNone(child.poll())
        (directory / "release-v2").touch()
        self.finish(child, 1)

    def test_group_cancellation_reaches_both_real_runner_children(self):
        child, directory = self.start()
        entered = self.entered(directory)
        child.terminate()
        self.finish(child, 128 + signal.SIGTERM)
        for entry in entered.values():
            self.wait_for(lambda: self.stopped(entry["pid"]))

    def test_supervisor_failure_cleans_nested_suite_group(self):
        child, directory = self.start()
        entered = self.entered(directory)
        child.kill()
        child.wait(timeout=5)
        self.cleanup_jobs()
        for entry in entered.values():
            self.assertTrue(self.stopped(entry["pid"]))
            self.assertFalse(LIVE_GROUP(entry["group"]))
        self.assertEqual(self.owned_children(), [])


if __name__ == "__main__":
    unittest.main()
