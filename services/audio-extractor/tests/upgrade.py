"""Optional migration test for a Linux container with both pairs of binaries.

OLD_BIN_DIR defaults to /build (C API), NEW_BIN_DIR to /new (Go API).
One private data volume is reused for the upgrade and the rollback.
"""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import integration
import recovery


class Upgrade(unittest.TestCase):
    submit = integration.Integration.submit
    upload = integration.Integration.upload
    result = integration.Integration.result
    expect = integration.Integration.expect
    ack = integration.Integration.ack
    status = recovery.Recovery.status
    pause = recovery.Recovery.pause
    worker = recovery.Recovery.worker

    def start(self, directory):
        self.api.stop()
        with patch.object(integration, "BIN_DIR", directory), patch.dict(
                os.environ, WORKERS="1", WORKER_JOBS="8", TASK_TIMEOUT_SECONDS="60"):
            self.api.start()

    def fetch(self, path):
        raw = self.expect(self.api.request("GET", path + "/result"), 200)[1]
        info = json.loads(raw)["result"]
        headers, audio = self.expect(self.api.request("GET", info["audio_path"]), 200)
        self.assertEqual(headers["ETag"], '"' + info["sha256"] + '"')
        self.assertEqual(len(audio), info["size_bytes"])
        self.assertEqual(hashlib.sha256(audio).hexdigest(), info["sha256"])
        return raw, audio

    def test_upgrade_and_rollback(self):
        old = Path(os.environ.get("OLD_BIN_DIR", "/build")).resolve()
        new = Path(os.environ.get("NEW_BIN_DIR", "/new")).resolve()
        self.assertNotEqual(old, new)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        integration.fixtures(self.root)
        self.api = integration.Service(self.root)
        self.addCleanup(self.api.stop)

        self.start(old)
        retained = self.submit("old/unclaimed&ready")
        event = self.result(retained)
        original = self.fetch(retained)
        status = self.status(retained)
        consumed = self.submit("old-acked")
        receipt = self.result(consumed)["event_id"]
        self.expect(self.ack(consumed, receipt), 200)

        # Block the single worker, then crash with one running and one queued.
        self.pause()
        running = self.submit("old-running")
        deadline = time.monotonic() + 5
        while self.status(running)["status"] != "running":
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.02)
        queued = self.submit("old-queued", profile="wav_16k_mono")
        self.assertEqual(self.status(queued)["status"], "queued")
        self.api.stop(crash=True)

        self.start(new)
        self.assertEqual(self.status(retained), status)
        self.assertEqual(self.submit("old/unclaimed&ready"), retained)
        self.expect(self.upload("old/unclaimed&ready", audio_track=0), 409)
        self.assertEqual(self.fetch(retained), original)  # exact C event bytes
        self.expect(self.api.request("GET", retained + "/audio", owner="b"), 404)
        self.expect(self.ack(retained, event["event_id"]), 200)
        self.assertEqual(self.submit("old-acked"), consumed)
        self.assertEqual(self.status(consumed)["consumption"], "ack")
        self.expect(self.api.request("GET", consumed + "/result"), 410)
        self.expect(self.api.request("GET", consumed + "/audio"), 410)
        self.expect(self.ack(consumed, receipt), 200)
        self.assertEqual(self.result(running)["status"], "succeeded")
        self.assertEqual(self.status(running)["attempt"], 2)
        self.assertEqual(self.result(queued)["result"]["codec"], "pcm_s16le")
        self.assertEqual(self.status(queued)["attempt"], 1)
        fresh = self.submit("go-new", profile="wav_16k_mono")
        fresh_event = self.result(fresh)
        _, fresh_audio = self.fetch(fresh)

        self.start(old)
        self.assertEqual(self.submit("go-new", profile="wav_16k_mono"), fresh)
        # The old HTTP layer reserializes JSON, so compare values on rollback.
        raw, data = self.fetch(fresh)
        self.assertEqual(json.loads(raw), fresh_event)
        self.assertEqual(data, fresh_audio)
        self.expect(self.ack(fresh, fresh_event["event_id"]), 200)
        self.expect(self.api.request("GET", retained + "/audio"), 410)
        self.expect(self.ack(retained, event["event_id"]), 200)


if __name__ == "__main__":
    unittest.main(verbosity=2)
