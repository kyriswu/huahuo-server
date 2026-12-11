"""The two build profiles must resolve identical runtime artifacts."""

from hashlib import sha256
from io import BytesIO
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch

import model_lock


ROOT = Path(__file__).resolve().parent


class BuildSourceTests(unittest.TestCase):
    def test_base_and_linux_wheel_lock(self):
        docker = (ROOT / "Dockerfile").read_text()
        self.assertIn("ARG VOICEPRINT_BUILD_SOURCE=official", docker.splitlines())
        bases = re.findall(r"^FROM (.+?)@sha256:([0-9a-f]{64}) AS python-(official|beijing)$", docker, re.M)
        self.assertEqual({mode: repo for repo, _, mode in bases},
                         {"official":"docker.io/library/python:3.12-slim-trixie",
                          "beijing":"docker.devtool.uk/library/python:3.12-slim-trixie"})
        self.assertEqual(len({digest for _, digest, _ in bases}), 1)
        self.assertIn("FROM python-${VOICEPRINT_BUILD_SOURCE} AS base", docker)
        pins = {line for line in (ROOT / "requirements.txt").read_text().splitlines()
                if line and not line.startswith("#")}
        lock = (ROOT / "requirements-linux.lock").read_text().replace(chr(92) + "\n", "")
        entries = [entry.split() for entry in lock.splitlines() if entry and not entry.startswith("#")]
        self.assertEqual({entry[0] for entry in entries}, pins)
        for _, *hashes in entries:
            self.assertTrue(hashes and all(re.fullmatch(r"--hash=sha256:[0-9a-f]{64}", digest) for digest in hashes))
        self.assertIn("!requirements-linux.lock", (ROOT / ".dockerignore").read_text().splitlines())

    def test_mirrored_download_verifies_hash_and_preserves_previous_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model"
            path.write_bytes(b"original")
            with patch("urllib.request.urlopen", return_value=BytesIO(b"unexpected bytes")) as open_url:
                with self.assertRaisesRegex(ValueError, "SHA-256"):
                    model_lock.download_model(path, "beijing")
            open_url.assert_called_once_with(model_lock.MODEL_SOURCES["beijing"], timeout=20)
            self.assertEqual(path.read_bytes(), b"original")
            with patch("urllib.request.urlopen") as open_url:
                with self.assertRaisesRegex(ValueError, "Unknown"):
                    model_lock.download_model(path, "other")
                open_url.assert_not_called()

    def test_upstream_is_the_default_and_only_transient_errors_retry(self):
        data = b"verified fixture"
        with tempfile.TemporaryDirectory() as directory, patch.object(model_lock, "MODEL_SHA256", sha256(data).hexdigest()):
            path = Path(directory) / "model"
            with patch("urllib.request.urlopen", side_effect=[TimeoutError(), BytesIO(data)]) as open_url, patch("time.sleep"):
                model_lock.download_model(path)
            self.assertEqual(path.read_bytes(), data)
            self.assertEqual(open_url.call_count, 2)
            self.assertTrue(all(call.args == (model_lock.MODEL_SOURCES["official"],) for call in open_url.call_args_list))
            with patch("urllib.request.urlopen", side_effect=TimeoutError()) as open_url, patch("time.sleep"):
                with self.assertRaisesRegex(RuntimeError, "failed: TimeoutError"):
                    model_lock.download_model(path)
            self.assertEqual(open_url.call_count, 2)
            self.assertEqual(path.read_bytes(), data)
