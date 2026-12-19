"""HTTP contract checks with a deterministic extractor. Real audio is tested separately."""

import asyncio
import json
import subprocess
import threading
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import httpx

from app import MAX_BODY_BYTES, create_app
from engine import AudioError


class TestEngine:
    dimension = 192
    model_id = "test-model"

    def __init__(self, path):
        self.calls = []

    def extract(self, audio, enrollment, *, app_sample=False, trace_id=None):
        self.calls.append((audio, enrollment, app_sample, trace_id))
        if audio == b"silence":
            raise AudioError("insufficient_audio")
        return SimpleNamespace(vector=[1.0] + [0.0] * 191, duration_ms=12000, speech_ms=9400)


class ServiceContract(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.app = create_app(TestEngine)
        with patch.dict(os.environ, VOICEPRINT_API_TOKEN="fixture-token"):
            lifespan = self.app.router.lifespan_context(self.app)
            await self.enterAsyncContext(lifespan)
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app), base_url="http://voiceprint.test",
            headers={"Authorization": "Bearer fixture-token"}))
        self.audio = {"audio": ("sample.wav", b"fixture", "audio/wav")}

    async def test_enroll_then_recognize_single_candidate(self):
        enrollment = (await self.client.post("/v1/embeddings", files=self.audio)).json()
        self.assertEqual(enrollment["dimension"], 192)
        template = {k: enrollment[k] for k in ("modelId", "vector")}
        template["personId"] = "someone"
        options = {"threshold": 0.75, "margin": 0.05, "candidates": [template]}
        result = await self.client.post("/v1/recognitions", files=self.audio, data={"options": json.dumps(options)})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["personId"], "someone")
        self.assertEqual(result.json()["status"], "matched")
        self.assertNotIn("vector", result.json())
        self.assertEqual(self.app.state.engine.calls, [(b"fixture", True, False, None), (b"fixture", False, False, None)])
        template["modelId"] = "different-preprocessing"
        mismatch = await self.client.post("/v1/recognitions", files=self.audio, data={"options": json.dumps(options)})
        self.assertEqual((mismatch.status_code, mismatch.json()["code"]), (409, "incompatible_model"))

    async def test_auth_probes_and_admission(self):
        self.assertEqual((await self.client.get("/readyz")).json()["modelId"], TestEngine.model_id)
        denied = await self.client.post("/v1/embeddings", headers={"Authorization": "Bearer wrong"})
        self.assertEqual(denied.status_code, 401)
        self.app.state.slot.acquire_nowait()
        try:
            busy = await self.client.post("/v1/embeddings", files=self.audio)
            self.assertEqual((busy.status_code, busy.headers["Retry-After"]), (429, "1"))
            self.assertEqual((await self.client.get("/healthz")).status_code, 200)
        finally:
            self.app.state.slot.release()
        self.assertEqual(self.app.state.engine.calls, [])

    async def test_limits_and_bad_form_release_slot(self):
        async def oversized():
            yield b'--x\r\nContent-Disposition: form-data; name="audio"; filename="x.wav"\r\n\r\n'
            yield b"a" * MAX_BODY_BYTES
        too_big = await self.client.post("/v1/embeddings", content=oversized(),
                                         headers={"Content-Type": "multipart/form-data; boundary=x"})
        self.assertEqual(too_big.status_code, 413)
        missing = await self.client.post("/v1/recognitions", files=self.audio)
        self.assertEqual(missing.status_code, 422)
        silence = await self.client.post("/v1/embeddings", files={"audio": ("silent.wav", b"silence")})
        self.assertEqual((silence.status_code, silence.json()["code"]), (422, "insufficient_audio"))
        self.assertEqual(self.app.state.engine.calls, [(b"silence", True, False, None)])

    async def test_app_sample_and_trace_are_passed_to_the_enrollment_engine(self):
        headers = {"X-Voiceprint-App-Sample": "true", "X-Trace-Id": "fixture-trace"}
        enrollment = await self.client.post("/v1/embeddings", files=self.audio, headers=headers)
        self.assertEqual(enrollment.status_code, 200)
        self.assertEqual(self.app.state.engine.calls, [(b"fixture", True, True, "fixture-trace")])
        await self.client.post("/v1/embeddings", files=self.audio, headers={"X-Trace-Id": "unsafe trace"})
        self.assertEqual(self.app.state.engine.calls[-1], (b"fixture", True, False, None))

    async def test_stalled_inference_degrades_probes_and_triggers_worker_replacement(self):
        release = threading.Event()
        started = asyncio.Event()
        restart = asyncio.Event()
        loop = asyncio.get_running_loop()
        extract = self.app.state.engine.extract

        def slow(*args, **kwargs):
            loop.call_soon_threadsafe(started.set)
            release.wait(3)
            return extract(*args, **kwargs)

        with (patch.object(self.app.state.engine, "extract", slow),
              patch("app.INFERENCE_UNHEALTHY_SECONDS", 0.02), patch("app.INFERENCE_RESTART_SECONDS", 0.08),
              patch("app.restart_stalled_worker", restart.set)):
            task = asyncio.create_task(self.client.post("/v1/embeddings", files=self.audio))
            try:
                await asyncio.wait_for(started.wait(), 1)
                await asyncio.wait_for(restart.wait(), 1)
                for route in ("/healthz", "/readyz"):
                    self.assertEqual((await self.client.get(route)).status_code, 503)
            finally:
                release.set()
                self.assertEqual((await task).status_code, 200)
        self.assertEqual((await self.client.get("/readyz")).status_code, 200)

    async def test_ffmpeg_timeout_is_retryable(self):
        from engine import decode
        with (patch.object(self.app.state.engine, "extract", side_effect=lambda audio, **_: decode(audio)),
              patch("engine.subprocess.run", side_effect=subprocess.TimeoutExpired("ffmpeg", 8))):
            result = await self.client.post("/v1/embeddings", files=self.audio)
        self.assertEqual((result.status_code, result.json()["code"]), (503, "decoder_timeout"))

    async def test_token_is_required_at_startup(self):
        other = create_app(TestEngine)
        with patch.dict(os.environ, VOICEPRINT_API_TOKEN=""):
            with self.assertRaises(RuntimeError):
                async with other.router.lifespan_context(other):
                    self.fail("Service started without an internal token")


if __name__ == "__main__":
    unittest.main()
