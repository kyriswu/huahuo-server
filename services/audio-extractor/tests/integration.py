"""Exercise the Linux API and libav worker with synthetic media."""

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
TOKEN = secrets.token_hex(32)
EXTRACTIONS = "/v1/extractions"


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
    with (root / "oversize.mp4").open("wb") as file:
        file.truncate(1024**2 + 1)


def multipart(path, **fields):
    boundary = "fixture-" + secrets.token_hex(8)
    parts = []
    for name, value in fields.items():
        parts.append((f'--{boundary}\r\nContent-Disposition: form-data; '
                      f'name="{name}"\r\n\r\n{value}\r\n').encode())
    parts.extend([
        (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
         f'filename="{path.name}"\r\nContent-Type: application/octet-stream\r\n\r\n').encode(),
        path.read_bytes(), f"\r\n--{boundary}--\r\n".encode(),
    ])
    return {"Content-Type": f"multipart/form-data; boundary={boundary}"}, b"".join(parts)


def wait_for(condition, reason, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if condition():
            return
        time.sleep(0.03)
    raise TimeoutError(reason)


class Service:
    def __init__(self, root):
        self.data = root / "scratch"
        self.data.mkdir(mode=0o700)
        self.clients = root / "clients.json"
        self.clients.write_text(json.dumps([{"name": "fixture", "token": TOKEN}]))
        self.clients.chmod(0o600)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.proc = None

    def request(self, method, path, body=None, headers=None, token=TOKEN):
        headers = dict(headers or {})
        if token is not None:
            headers["Authorization"] = "Bearer " + token
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request(method, path, body, headers)
            with conn.getresponse() as response:
                return response.status, response.headers, response.read()
        finally:
            conn.close()

    def start(self):
        env = dict(os.environ, DATA_DIR=str(self.data), PORT=str(self.port),
                   CLIENTS_FILE=str(self.clients), WORKERS="1", MAX_INPUT_MIB="1",
                   MAX_OUTPUT_MIB="1", TASK_TIMEOUT_SECONDS="5")
        self.proc = subprocess.Popen([str(BIN_DIR / "extractor-api")], env=env, start_new_session=True)

        def ready():
            if self.proc.poll() is not None:
                raise RuntimeError(f"API exited during startup: {self.proc.returncode}")
            try:
                return self.request("GET", "/readyz", token=None)[0] == 200
            except OSError:
                return False

        wait_for(ready, "API did not become ready")

    def stop(self):
        if self.proc is None:
            return
        proc = self.proc
        self.proc = None
        proc.terminate()
        try:
            rc = proc.wait(timeout=15)
            if rc != 0:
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

    def error(self, response, status, code=None):
        headers, body = self.expect(response, status)
        self.assertEqual(headers.get_content_type(), "application/json")
        error = json.loads(body)["error"]["code"]
        if code is not None:
            self.assertEqual(error, code)
        else:
            self.assertRegex(error, r"^[A-Z_]+$")

    def extract(self, file="two.mp4", token=TOKEN, **fields):
        headers, body = multipart(self.root / file, **fields)
        return self.api.request("POST", EXTRACTIONS, body, headers, token=token)

    def audio(self, response, codec, mime, ext, *, offset_known=False):
        headers, data = self.expect(response, 200)
        self.assertEqual(headers.get_content_type(), mime)
        self.assertEqual(headers.get_content_disposition(), "attachment")
        self.assertEqual(headers.get_filename(), f"audio.{ext}")
        self.assertEqual(int(headers["Content-Length"]), len(data))
        self.assertEqual(headers["X-Audio-SHA256"], hashlib.sha256(data).hexdigest())
        if offset_known:
            self.assertAlmostEqual(int(headers["X-Audio-Offset-Ms"]), 0, delta=100)
        output = self.root / "download"
        output.write_bytes(data)
        streams = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_streams", "-of", "json", output
        ], timeout=10))["streams"]
        self.assertEqual(len(streams), 1)
        self.assertEqual(streams[0]["codec_name"], codec)
        self.assertEqual(list(self.api.data.iterdir()), [])
        return output, streams[0]

    def test_copy_default_and_explicit_tracks(self):
        for index, options in ((1, {}), (0, {"audio_track": 0, "profile": "copy"})):
            with self.subTest(index=index):
                output, _ = self.audio(self.extract(**options), "aac", "audio/mp4", "m4a", offset_known=True)
                self.assertEqual(payload_hash(output), payload_hash(self.root / "two.mp4", index))

    def test_copy_mp3_and_transcode(self):
        output, _ = self.audio(self.extract("mp3.mkv", profile="copy"), "mp3", "audio/mpeg", "mp3")
        self.assertEqual(payload_hash(output), payload_hash(self.root / "mp3.mkv"))
        _, stream = self.audio(self.extract(profile="wav_16k_mono"), "pcm_s16le", "audio/wav", "wav")
        self.assertEqual((stream["sample_rate"], stream["channels"]), ("16000", 1))
        output, stream = self.audio(self.extract("pcm.mkv"), "flac", "audio/flac", "flac")
        self.assertEqual(stream["sample_rate"], "48000")
        self.assertEqual(payload_hash(output, codec="pcm_s16le"),
                         payload_hash(self.root / "pcm.mkv", codec="pcm_s16le"))

    def test_auth_and_removal_of_async_routes(self):
        self.error(self.extract(token=None), 401)
        self.error(self.extract(token="wrong-token"), 401)
        for method, path in (("POST", "/v1/tasks"), ("GET", "/v1/tasks/obsolete"),
                             ("GET", "/v1/tasks/obsolete/result"), ("GET", "/v1/tasks/obsolete/audio"),
                             ("POST", "/v1/tasks/obsolete/ack")):
            with self.subTest(path=path):
                self.expect(self.api.request(method, path), 404)

    def test_limits_and_unprocessable_inputs(self):
        self.error(self.extract("oversize.mp4"), 413, "PAYLOAD_TOO_LARGE")
        for file, opts, code in (
            ("silent.mp4", {}, "NO_AUDIO_TRACK"),
            ("broken.mp4", {}, "INVALID_MEDIA"),
            ("two.mp4", {"audio_track": 9}, "AUDIO_TRACK_NOT_FOUND"),
            ("pcm.mkv", {"profile": "copy"}, "UNSUPPORTED_COPY"),
            ("two.mp4", {"profile": "invalid"}, None),
            ("two.mp4", {"audio_track": "-1"}, None),
        ):
            with self.subTest(file=file, options=opts):
                self.error(self.extract(file, **opts), 422, code)
        self.assertEqual(list(self.api.data.iterdir()), [])

    def test_busy_during_upload_and_admission_recovers_after_disconnect(self):
        headers, body = multipart(self.root / "two.mp4")
        request = (
            f"POST {EXTRACTIONS} HTTP/1.1\r\nHost: 127.0.0.1\r\n"
            f"Authorization: Bearer {TOKEN}\r\n"
            f"Content-Type: {headers['Content-Type']}\r\nContent-Length: {len(body)}\r\n\r\n"
        ).encode()
        with socket.create_connection(("127.0.0.1", self.api.port), timeout=5) as upload:
            upload.sendall(request + body[:512])
            wait_for(lambda: self.api.request("GET", "/capacityz", token=None)[0] == 503,
                     "partial upload did not reserve worker capacity")
            self.error(self.extract(), 503, "SERVICE_UNAVAILABLE")
            self.expect(self.api.request("GET", "/readyz", token=None), 200)
            self.expect(self.api.request("GET", "/healthz", token=None), 200)
        wait_for(lambda: self.api.request("GET", "/capacityz", token=None)[0] == 200,
                 "disconnect did not release worker capacity")
        self.audio(self.extract(), "aac", "audio/mp4", "m4a")

    def test_restart_with_an_empty_scratch_directory(self):
        previous_scratch = self.api.data
        self.audio(self.extract(), "aac", "audio/mp4", "m4a")
        self.api.stop()
        self.assertEqual(list(previous_scratch.iterdir()), [])
        previous_scratch.rmdir()
        self.api.data = self.root / "scratch-after-restart"
        self.api.data.mkdir(mode=0o700)
        self.api.start()
        self.audio(self.extract(), "aac", "audio/mp4", "m4a")


if __name__ == "__main__":
    unittest.main(verbosity=2)
