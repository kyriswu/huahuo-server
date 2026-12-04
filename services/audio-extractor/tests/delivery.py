"""Local TLS callback and result expiry tests. Requires openssl and integration.py."""
import hashlib
import hmac
import http.server
import json
import os
from pathlib import Path
import queue
import secrets
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import integration


class Sink(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.connection.settimeout(5)
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.count += 1
        status = 503 if self.server.count == 1 else 204
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.end_headers()
        self.server.messages.put((self.path, self.headers, body, status))

    def log_message(self, *args):
        pass


class Delivery(unittest.TestCase):
    # Reuse protocol helpers without inheriting the full integration test suite.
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
        cert, key = cls.root / "cert.pem", cls.root / "key.pem"
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-sha256",
            "-nodes", "-days", "1", "-subj", "/CN=localhost",
            "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
            "-keyout", key, "-out", cert
        ], check=True, timeout=20, stderr=subprocess.PIPE)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        sink = http.server.HTTPServer(("127.0.0.1", 0), Sink)
        cls.addClassCleanup(sink.server_close)
        sink.count = 0
        cls.messages = sink.messages = queue.Queue()
        sink.socket = tls.wrap_socket(sink.socket, server_side=True)
        threading.Thread(target=sink.serve_forever, daemon=True).start()
        cls.addClassCleanup(sink.shutdown)
        cls.url = f"https://127.0.0.1:{sink.server_port}/delivery"
        cls.secret = secrets.token_hex(32)
        cls.api = integration.Service(cls.root)
        clients = json.loads(cls.api.clients.read_text())
        clients[0].update(callback_url=cls.url, callback_secret=cls.secret)
        cls.api.clients.write_text(json.dumps(clients))
        cls.cert = str(cert)

    def start(self, ttl):
        self.addCleanup(self.api.stop)
        with patch.dict(os.environ, CALLBACK_CA_FILE=self.cert, RESULT_TTL_SECONDS=str(ttl)):
            self.api.start()

    def receive(self, expected):
        path, headers, body, status = self.messages.get(timeout=30)
        self.assertEqual(status, expected)
        self.assertEqual(path, "/delivery")
        event_id = headers["X-Extractor-Event-Id"]
        self.assertEqual(event_id, json.loads(body)["event_id"])
        timestamp = headers["X-Extractor-Timestamp"]
        self.assertLess(abs(time.time() - int(timestamp)), 30)
        signed = f"{timestamp}.{event_id}.".encode("ascii") + body
        signature = "v1=" + hmac.new(self.secret.encode(), signed, "sha256").hexdigest()
        self.assertTrue(hmac.compare_digest(signature, headers["X-Extractor-Signature"]))
        return body

    def test_retry_then_explicit_ack(self):
        self.start(ttl=90)
        self.expect(self.upload("unregistered", callback_url=self.url + "/other"), 422)
        self.expect(self.upload("wrong-owner", owner="b", callback_url=self.url), 422)
        path = self.submit("delivery", callback_url=self.url)
        body = self.receive(503)
        self.assertEqual(body, self.receive(204))
        # Restart gracefully so the delivery thread finishes recording the 2xx.
        self.api.stop()
        self.start(ttl=90)
        event = self.result(path)
        self.assertEqual(event, json.loads(body))
        _, data = self.expect(self.api.request("GET", path + "/audio"), 200)
        self.assertEqual(hashlib.sha256(data).hexdigest(), event["result"]["sha256"])
        self.expect(self.ack(path, event["event_id"]), 200)
        self.expect(self.api.request("GET", path + "/audio"), 410)
        self.expect(self.api.request("GET", path + "/result"), 410)

    def test_expiry_without_ack(self):
        self.start(ttl=3)
        path = self.submit("ttl")
        self.result(path)
        self.expect(self.api.request("GET", path + "/audio"), 200)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            r = self.api.request("GET", path + "/result")
            if r[0] == 410:
                break
            self.expect(r, 200)
            time.sleep(0.1)
        else:
            self.fail("Result did not expire")
        self.expect(self.api.request("GET", path + "/audio"), 410)
        self.expect(self.api.request("GET", path), 200)
        self.assertEqual(self.submit("ttl"), path)


if __name__ == "__main__":
    unittest.main(verbosity=2)
