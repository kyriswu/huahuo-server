import io
import json
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np

from engine import AudioError, Engine, MAX_SAMPLES, SAMPLE_RATE, decode, log_enrollment_quality


def wav(samples: np.ndarray) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as file:
        file.setparams((1, 2, SAMPLE_RATE, 0, "NONE", ""))
        file.writeframes(samples.astype("<i2").tobytes())
    return output.getvalue()


class AudioTests(unittest.TestCase):
    def test_duration_is_measured_after_decoding_to_samples(self):
        self.assertEqual(decode(wav(np.zeros(MAX_SAMPLES))).size, MAX_SAMPLES)
        with self.assertRaisesRegex(AudioError, "^audio_too_long$"):
            decode(wav(np.zeros(MAX_SAMPLES + 1)))

    def test_seekable_m4a_and_unsupported_data(self):
        # Default MOV output places its seek table after the audio packets.
        with tempfile.TemporaryDirectory() as directory:
            m4a = Path(directory, "clip.m4a")
            subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-c:a", "aac", str(m4a)],
                           input=wav(np.zeros(SAMPLE_RATE)), check=True)
            self.assertLess(abs(decode(m4a.read_bytes()).size - SAMPLE_RATE), 1024)
        with self.assertRaisesRegex(AudioError, "^invalid_audio$"):
            decode(b"not an audio stream")

    def test_silence_and_short_enrollment_do_not_reach_model(self):
        engine = object.__new__(Engine)
        for samples, enrollment in [(10 * SAMPLE_RATE, True), (9 * SAMPLE_RATE, True),
                                    (3 * SAMPLE_RATE, False)]:
            with self.subTest(samples=samples, enrollment=enrollment):
                with self.assertRaisesRegex(AudioError, "^insufficient_audio$"):
                    engine.extract(wav(np.zeros(samples)), enrollment)

    def test_clipping_and_incompatible_speech_windows(self):
        engine = object.__new__(Engine)
        engine.dimension = 2
        samples = np.ones(10 * SAMPLE_RATE, dtype="<i2")
        empty = np.empty(0, dtype="<i2")
        with patch("engine.split_speech_frames", return_value=(samples * 32767, empty)):
            with self.assertRaisesRegex(AudioError, "^clipped_audio$"):
                engine.extract(wav(samples), True)
        first, second = np.eye(2, dtype=np.float32)
        with (patch("engine.split_speech_frames", return_value=(samples, empty)),
              patch.object(engine, "_infer", side_effect=[first, first, second, second])):
            with self.assertRaisesRegex(AudioError, "^inconsistent_speaker$"):
                engine.extract(wav(samples), True)

    def test_low_snr_and_volume_are_logged_without_rejecting_enrollment(self):
        engine = object.__new__(Engine)
        engine.dimension = 2
        speech = np.full(6 * SAMPLE_RATE, 100, dtype="<i2")
        noise = np.full(6 * SAMPLE_RATE, 80, dtype="<i2")
        vector = np.array([1.0, 0.0], dtype=np.float32)
        with (patch("engine.split_speech_frames", return_value=(speech, noise)),
              patch.object(engine, "_infer", return_value=vector),
              self.assertLogs("uvicorn.error", level="INFO") as logs):
            result = engine.extract(wav(np.concatenate((speech, noise))), True,
                                    app_sample=True, trace_id="fixture-trace")
        self.assertEqual(result.vector, [1.0, 0.0])
        self.assertEqual(result.speech_ms, 6000)
        self.assertEqual(len(logs.records), 1)
        self.assertEqual(json.loads(logs.records[0].getMessage()), {
            "event": "voiceprint.enrollment.quality", "traceId": "fixture-trace",
            "appSample": True, "durationMs": 12000, "speechMs": 6000,
            "nonSpeechMs": 6000, "snrDb": -2.5, "speechRmsDbfs": -50.31,
        })

    def test_snr_needs_half_a_second_of_non_speech(self):
        speech = np.full(10 * SAMPLE_RATE, 3276, dtype="<i2")
        with self.assertLogs("uvicorn.error", level="INFO") as logs:
            log_enrollment_quality(10480, speech, np.zeros(7680, dtype="<i2"), True, None)
            log_enrollment_quality(10500, speech, np.zeros(8000, dtype="<i2"), True, None)
            log_enrollment_quality(10000, np.empty(0, dtype="<i2"), speech, True, None)
        short, enough, silent = (json.loads(record.getMessage()) for record in logs.records)
        self.assertIsNone(short["snrDb"])
        self.assertEqual(short["speechRmsDbfs"], -20.0)
        self.assertGreater(enough["snrDb"], 60)
        self.assertIsNone(silent["snrDb"])
        self.assertIsNone(silent["speechRmsDbfs"])

    def test_app_sample_duration_rejected_before_embedding(self):
        engine = object.__new__(Engine)
        with (patch.object(engine, "_infer") as infer,
              self.assertLogs("uvicorn.error", level="INFO") as logs):
            with self.assertRaisesRegex(AudioError, "^invalid_duration$"):
                engine.extract(wav(np.zeros(9 * SAMPLE_RATE)), True, app_sample=True)
            self.assertEqual(json.loads(logs.records[0].getMessage())["durationMs"], 9000)
            with self.assertRaisesRegex(AudioError, "^invalid_duration$"):
                engine.extract(wav(np.zeros(60 * SAMPLE_RATE + 1)), True, app_sample=True)
            infer.assert_not_called()

    def test_only_app_enrollment_accepts_sixty_seconds(self):
        engine = object.__new__(Engine)
        engine.dimension = 2
        audio = wav(np.full(60 * SAMPLE_RATE, 3000, dtype="<i2"))
        with (patch("engine.split_speech_frames", side_effect=lambda pcm: (pcm, np.empty(0, dtype=pcm.dtype))),
              patch.object(engine, "_infer", return_value=np.array([1.0, 0.0], dtype=np.float32))):
            result = engine.extract(audio, True, app_sample=True)
            self.assertEqual(result.duration_ms, 60_000)
            self.assertEqual(result.speech_ms, 60_000)
        with self.assertRaisesRegex(AudioError, "^audio_too_long$"):
            engine.extract(audio, True)
        with self.assertRaisesRegex(AudioError, "^audio_too_long$"):
            engine.extract(audio, False)

    def test_recognition_does_not_record_enrollment_quality(self):
        engine = object.__new__(Engine)
        engine.dimension = 2
        speech = np.full(3 * SAMPLE_RATE, 100, dtype="<i2")
        with (patch("engine.split_speech_frames", return_value=(speech, np.empty(0, dtype="<i2"))),
              patch.object(engine, "_infer", return_value=np.array([1.0, 0.0], dtype=np.float32)),
              patch("engine.log_enrollment_quality") as log):
            self.assertEqual(engine.extract(wav(speech)).vector, [1.0, 0.0])
        log.assert_not_called()

    def test_telemetry_failure_does_not_block_a_valid_enrollment(self):
        engine = object.__new__(Engine)
        engine.dimension = 2
        speech = np.full(10 * SAMPLE_RATE, 3000, dtype="<i2")
        with (patch("engine.split_speech_frames", return_value=(speech, np.empty(0, dtype="<i2"))),
              patch.object(engine, "_infer", return_value=np.array([1.0, 0.0], dtype=np.float32)),
              patch("engine.log_enrollment_quality", side_effect=OSError("log unavailable"))):
            self.assertEqual(engine.extract(wav(speech), True, app_sample=True).vector, [1.0, 0.0])
