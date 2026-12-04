"""Run with python3 tests/integration.py in the Linux test image.

Needs ffmpeg/ffprobe and both executables in BIN_DIR (default /build).
Only synthetic fixtures are used. Clients share an isolated temporary data volume.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import tempfile
import time
import unittest


BIN_DIR = Path(os.environ.get("BIN_DIR", "/build")).resolve()
TOKENS = {name: secrets.token_hex(32) for name in ("a", "b")}


def ffmpeg(*args):
    return subprocess.check_output(
        ["ffmpeg", "-nostdin", "-v", "error", *map(str, args)], timeout=30
    )


def payload_hash(path, index=0, codec="copy"):
    return ffmpeg("-i", path, "-map", f"0:a:{index}", "-c:a", codec,
                  "-f", "hash", "-hash", "sha256", "-")


def fixtures(root):
    video = ["-f", "lavfi", "-i", "color=size=96x64:rate=10:duration=1"]
    tone = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1"]
    other = ["-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=1"]
    # Keep moov at the end and mark the second audio stream default.
    ffmpeg(*video, *tone, *other, "-map", "0:v", "-map", "1:a", "-map", "2:a",
           "-c:v", "mpeg4", "-c:a", "aac", "-ac", "2",
           "-disposition:a:0", "0", "-disposition:a:1", "default", root / "two.mp4")
    ffmpeg(*video, "-c:v", "mpeg4", root / "silent.mp4")
    ffmpeg(*video, *tone, "-c:v", "mpeg4", "-c:a", "pcm_s16le", root / "pcm.mkv")
    ffmpeg(*video, *tone, "-c:v", "mpeg4", "-c:a", "libmp3lame", root / "mp3.mkv")
    (root / "broken.mp4").write_bytes(b"This file contains no media.")


class Service:
    def __init__(self, root):
        self.data = root / "data"
        self.data.mkdir(mode=0o700)
        self.clients = root / "clients.json"
        self.clients.write_text(json.dumps([
            {"name": name, "token": token} for name, token in TOKENS.items()
        ]))
        self.clients.chmod(0o600)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.proc = None

    def request(self, method, path, body=None, headers=None, owner="a"):
        headers = dict(headers or {})
        if owner is not None:
            headers["Authorization"] = "Bearer " + TOKENS[owner]
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request(method, path, body, headers)
            r = conn.getresponse()
            return r.status, r.headers, r.read()
        finally:
            conn.close()

    def start(self):
        env = dict(os.environ, DATA_DIR=str(self.data), PORT=str(self.port),
                   CLIENTS_FILE=str(self.clients), PATH=f"{BIN_DIR}:{os.environ['PATH']}")
        self.proc = subprocess.Popen(
            [str(BIN_DIR / "extractor-api")], env=env, start_new_session=True
        )
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"API exited during startup: {self.proc.returncode}")
            try:
                if self.request("GET", "/readyz", owner=None)[0] == 200:
                    return
            except (ConnectionError, OSError):
                pass
            time.sleep(0.05)
        raise TimeoutError("API did not become ready")

    def stop(self, crash=False):
        if self.proc is None:
            return
        proc = self.proc
        self.proc = None
        if crash:
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.terminate()
        try:
            rc = proc.wait(timeout=15)
            if not crash and rc != 0:
                raise RuntimeError(f"API exited with status {rc}")
        finally:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait(timeout=5)


class Integration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = Path(tmp.name)
        fixtures(cls.root)
        cls.api = Service(cls.root)
        cls.addClassCleanup(cls.api.stop)
        cls.api.start()

    def expect(self, response, expected):
        status, headers, body = response
        self.assertEqual(status, expected, f"HTTP {status}: {body[:240]!r}")
        return headers, body

    def upload(self, key, file="two.mp4", owner="a", **fields):
        boundary = "fixture-" + secrets.token_hex(8)
        parts = []
        for name, value in fields.items():
            parts.append((f'--{boundary}\r\nContent-Disposition: form-data; '
                          f'name="{name}"\r\n\r\n{value}\r\n').encode())
        parts.extend([
            (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
             f'filename="{file}"\r\nContent-Type: application/octet-stream\r\n\r\n').encode(),
            (self.root / file).read_bytes(), f"\r\n--{boundary}--\r\n".encode()
        ])
        headers = {"Content-Type": f"multipart/form-data; boundary={boundary}"}
        if key is not None:
            headers["Idempotency-Key"] = key
        return self.api.request("POST", "/v1/tasks", b"".join(parts), headers, owner)

    def submit(self, *args, **kwargs):
        headers, data = self.expect(self.upload(*args, **kwargs), 202)
        path = "/v1/tasks/" + json.loads(data)["task_id"]
        self.assertEqual(headers["Location"], path)
        return path

    def result(self, path, status="succeeded", owner="a"):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            response = self.api.request("GET", path + "/result", owner=owner)
            if response[0] == 409:
                time.sleep(0.03)
                continue
            event = json.loads(self.expect(response, 200)[1])
            self.assertEqual(event["status"], status, event)
            self.assertEqual(event["event"], "task." + status)
            self.assertEqual(event["task_id"], path.rsplit("/", 1)[1])
            self.assertTrue(event["event_id"])
            return event
        self.fail(f"Task did not finish: {path}")

    def ack(self, path, event_id, owner="a"):
        return self.api.request("POST", path + "/ack", json.dumps({"event_id": event_id}),
                                {"Content-Type": "application/json"}, owner)

    def audio(self, path, codec, track, transcoded):
        event = self.result(path)
        info = event["result"]
        self.assertIsNone(event["error"])
        self.assertEqual(info["audio_path"], path + "/audio")
        self.assertEqual(info["codec"], codec)
        self.assertEqual(info["audio_track"], track)
        self.assertIs(info["transcoded"], transcoded)
        self.assertAlmostEqual(info["duration_ms"], 1000, delta=100)
        self.assertIn("audio_offset_ms", info)
        headers, data = self.expect(self.api.request("GET", info["audio_path"]), 200)
        self.assertEqual(info["size_bytes"], len(data))
        self.assertEqual(info["sha256"], hashlib.sha256(data).hexdigest())
        self.assertEqual(headers["ETag"], '"' + info["sha256"] + '"')
        self.assertEqual(headers.get_content_type(), info["mime_type"])
        output = self.root / "download"
        output.write_bytes(data)
        streams = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_streams", "-of", "json", output
        ], timeout=10))["streams"]
        self.assertEqual(len(streams), 1)
        self.assertEqual(streams[0]["codec_name"], codec)
        return output, streams[0], event

    def test_copy_default_and_explicit_track(self):
        for index, options in ((1, {}), (0, {"audio_track": 0, "profile": "copy"})):
            with self.subTest(index=index):
                path = self.submit(f"track-{index}", **options)
                output, _, event = self.audio(path, "aac", index, False)
                self.assertEqual(payload_hash(output), payload_hash(self.root / "two.mp4", index))
                self.expect(self.ack(path, event["event_id"]), 200)

    def test_copy_mp3(self):
        path = self.submit("mp3", "mp3.mkv", profile="copy")
        output, _, event = self.audio(path, "mp3", 0, False)
        self.assertEqual(payload_hash(output), payload_hash(self.root / "mp3.mkv"))
        self.expect(self.ack(path, event["event_id"]), 200)

    def test_transcoding(self):
        path = self.submit("wav", profile="wav_16k_mono")
        _, stream, event = self.audio(path, "pcm_s16le", 1, True)
        self.assertEqual((stream["sample_rate"], stream["channels"]), ("16000", 1))
        self.expect(self.ack(path, event["event_id"]), 200)
        path = self.submit("flac", "pcm.mkv")
        output, stream, event = self.audio(path, "flac", 0, True)
        self.assertEqual(stream["sample_rate"], "48000")
        self.assertEqual(payload_hash(output, codec="pcm_s16le"),
                         payload_hash(self.root / "pcm.mkv", codec="pcm_s16le"))
        self.expect(self.ack(path, event["event_id"]), 200)

    def test_failure_events(self):
        for file, opts, error in [
            ("silent.mp4", {}, "NO_AUDIO_TRACK"),
            ("broken.mp4", {}, "INVALID_MEDIA"),
            ("two.mp4", {"audio_track": 9}, "AUDIO_TRACK_NOT_FOUND"),
            ("pcm.mkv", {"profile": "copy"}, "UNSUPPORTED_COPY"),
        ]:
            with self.subTest(error=error):
                path = self.submit(error, file, **opts)
                event = self.result(path, "failed")
                self.assertIsNone(event["result"])
                self.assertEqual(event["error"]["code"], error)
                self.expect(self.ack(path, event["event_id"]), 200)

    def test_idempotency_and_isolation(self):
        self.expect(self.api.request("GET", "/healthz", owner=None), 200)
        a = self.submit("same-key")
        self.assertEqual(a, self.submit("same-key", profile="auto"))
        self.expect(self.upload("same-key", audio_track=0), 409)
        self.expect(self.upload("same-key", "pcm.mkv"), 409)
        b = self.submit("same-key", owner="b")
        self.assertNotEqual(a, b)
        event_a = self.result(a)
        event_b = self.result(b, owner="b")
        for suffix in ("", "/result", "/audio"):
            self.expect(self.api.request("GET", a + suffix, owner=None), 401)
            self.expect(self.api.request("GET", a + suffix, owner="b"), 404)
        self.expect(self.ack(a, event_a["event_id"], owner="b"), 404)
        self.expect(self.ack(a, event_b["event_id"]), 409)
        self.expect(self.ack(a, event_a["event_id"]), 200)
        self.expect(self.ack(b, event_b["event_id"], owner="b"), 200)

    def test_invalid_options(self):
        self.assertIn(self.upload(None)[0], (400, 422))
        for opts in ({"profile": "invalid"}, {"audio_track": "-1"}):
            self.expect(self.upload("bad-opt", **opts), 422)

    def test_range_and_ack(self):
        path = self.submit("range")
        event = self.result(path)
        headers, data = self.expect(self.api.request("GET", path + "/audio"), 200)
        size = len(data)
        for value, start, stop in [("bytes=0-31", 0, 32), ("bytes=32-", 32, size),
                                   ("bytes=-16", size - 16, size)]:
            h, chunk = self.expect(self.api.request(
                "GET", path + "/audio", headers={"Range": value}), 206)
            self.assertEqual(h["Content-Range"], f"bytes {start}-{stop - 1}/{size}")
            self.assertEqual(h["ETag"], headers["ETag"])
            self.assertEqual(chunk, data[start:stop])
        self.expect(self.api.request("GET", path + "/audio",
                                     headers={"Range": f"bytes={size}-"}), 416)
        for _ in range(2):
            self.expect(self.ack(path, event["event_id"]), 200)
        self.expect(self.api.request("GET", path + "/audio"), 410)
        self.expect(self.api.request("GET", path + "/result"), 410)

    def test_parallel_submit(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            paths = list(pool.map(self.submit, ["parallel-a", "parallel-a",
                                                "parallel-b", "parallel-c"]))
        self.assertEqual(paths[0], paths[1])
        self.assertEqual(len(set(paths)), 3)
        for path in set(paths):
            self.expect(self.ack(path, self.result(path)["event_id"]), 200)

    def test_restart(self):
        path = self.submit("restart")
        event = self.result(path)
        pending = self.submit("restart-pending", profile="wav_16k_mono")
        self.api.stop(crash=True)
        self.api.start()
        self.assertEqual(self.submit("restart"), path)
        self.assertEqual(self.result(path), event)
        _, data = self.expect(self.api.request("GET", path + "/audio"), 200)
        self.assertEqual(hashlib.sha256(data).hexdigest(), event["result"]["sha256"])
        self.assertEqual(self.submit("restart-pending", profile="wav_16k_mono"), pending)
        self.expect(self.ack(pending, self.result(pending)["event_id"]), 200)
        self.expect(self.ack(path, event["event_id"]), 200)
        self.api.stop()
        self.api.start()
        self.expect(self.api.request("GET", path + "/audio"), 410)
        self.expect(self.ack(path, event["event_id"]), 200)


if __name__ == "__main__":
    unittest.main(verbosity=2)
