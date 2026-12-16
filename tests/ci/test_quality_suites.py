#!/usr/bin/env python3
"""Exercise the real suite runner with private, controlled pnpm children."""

import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[2]
RUNNER = ROOT / "scripts/ci-quality-suites.mjs"
WRAPPER = ROOT / "scripts/ci-quality-test.py"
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

    def tearDown(self):
        for child in self.jobs:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.communicate(timeout=2)
            for stream in (child.stdout, child.stderr):
                stream.close()
        self.temp.cleanup()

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


if __name__ == "__main__":
    unittest.main()
