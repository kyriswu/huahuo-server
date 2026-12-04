"""Linux-only failure injection against a private API with one reusable worker."""
import json
import os
from pathlib import Path
import signal
import tempfile
import time
import unittest
from unittest.mock import patch

import integration


def children(parent):
    # A worker can be spawned from a scheduler thread. Scan by parent TGID.
    for path in Path("/proc").glob("[0-9]*/status"):
        try:
            fields = dict(line.split(":", 1) for line in path.read_text().splitlines()
                          if ":" in line)
            if int(fields.get("PPid", -1)) != parent:
                continue
            # Linux truncates the short process name at 15 characters.
            if fields["Name"].strip() == "extractor-worker"[:15]:
                yield int(path.parent.name), fields["State"].split()[0]
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue


class Recovery(unittest.TestCase):
    upload = integration.Integration.upload
    submit = integration.Integration.submit
    result = integration.Integration.result
    ack = integration.Integration.ack
    expect = integration.Integration.expect

    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = Path(tmp.name)
        integration.fixtures(cls.root)
        cls.api = integration.Service(cls.root)

    def setUp(self):
        self.addCleanup(self.api.stop)
        with patch.dict(os.environ, WORKERS="1", WORKER_JOBS="8",
                        TASK_TIMEOUT_SECONDS="1", MAX_INPUT_MIB="1"):
            self.api.start()

    def worker(self, exclude=None):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.api.request("GET", "/readyz", owner=None)[0] == 200:
                for pid, state in children(self.api.proc.pid):
                    if pid != exclude and state not in ("Z", "X"):
                        return pid
            time.sleep(0.02)
        self.fail("Worker not ready")

    def status(self, path):
        return json.loads(self.expect(self.api.request("GET", path), 200)[1])

    def pause(self):
        pid = self.worker()
        os.kill(pid, signal.SIGSTOP)

        def resume_if_needed():
            if self.api.proc and dict(children(self.api.proc.pid)).get(pid) == "T":
                try:
                    os.kill(pid, signal.SIGCONT)
                except ProcessLookupError:
                    pass

        self.addCleanup(resume_if_needed)
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            if self.api.proc and dict(children(self.api.proc.pid)).get(pid) == "T":
                return pid
            time.sleep(0.01)
        self.fail("Worker was not stopped")

    def succeed(self, key):
        path = self.submit(key)
        event = self.result(path)
        self.expect(self.ack(path, event["event_id"]), 200)

    def test_worker_timeout(self):
        self.succeed("timeout-warmup")
        stopped = self.pause()
        path = self.submit("timeout")
        event = self.result(path, "failed")
        self.assertEqual(event["error"]["code"], "PROCESSING_TIMEOUT")
        self.expect(self.ack(path, event["event_id"]), 200)
        self.worker(exclude=stopped)
        self.succeed("after-timeout")

    def test_killed_worker_retries_running_task(self):
        self.succeed("retry-warmup")
        stopped = self.pause()
        path = self.submit("retry")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            status = self.status(path)
            if status["status"] == "running":
                os.kill(stopped, signal.SIGKILL)
                break
            self.assertEqual(status["status"], "queued")
            time.sleep(0.01)
        else:
            self.fail("No running task observed")
        event = self.result(path)
        self.assertEqual(self.status(path)["attempt"], status["attempt"] + 1)
        self.worker(exclude=stopped)
        self.expect(self.ack(path, event["event_id"]), 200)

    def test_worker_reuse(self):
        self.succeed("reuse-1")
        first = self.worker()
        self.succeed("reuse-2")
        self.assertEqual(self.worker(), first)

    def test_switch_client_replaces_worker(self):
        self.succeed("client-a")
        first = self.worker()
        path = self.submit("client-b", owner="b")
        self.result(path, owner="b")
        self.assertNotEqual(self.worker(), first)

    def test_crash_after_rename_before_commit(self):
        self.pause()
        path = self.submit("crash-before-commit")
        deadline = time.monotonic() + 1
        while self.status(path)["status"] != "running":
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)
        self.api.stop(crash=True)
        # Simulate a published file with no committed terminal event.
        task_id = path.split("/")[-1]
        (self.api.data / ("out-" + task_id)).write_bytes(b"partial")
        self.api.start()
        event = self.result(path)
        self.assertEqual(self.status(path)["attempt"], 2)
        self.assertEqual(self.submit("crash-before-commit"), path)
        self.assertGreater(event["result"]["size_bytes"], len(b"partial"))
        self.expect(self.ack(path, event["event_id"]), 200)

    def test_input_limit(self):
        with (self.root / "oversize.mp4").open("wb") as f:
            f.truncate(1024**2 + 1)
        self.expect(self.upload("oversize", "oversize.mp4"), 413)
        self.succeed("oversize")  # Rejected uploads cannot claim the idempotency key.


if __name__ == "__main__":
    unittest.main(verbosity=2)
