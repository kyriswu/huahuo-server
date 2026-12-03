import io
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np

from engine import AudioError, Engine, MAX_SAMPLES, SAMPLE_RATE, decode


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
        with patch("engine.voiced_samples", return_value=samples * 32767):
            with self.assertRaisesRegex(AudioError, "^clipped_audio$"):
                engine.extract(wav(samples), True)
        first, second = np.eye(2, dtype=np.float32)
        with (patch("engine.voiced_samples", return_value=samples),
              patch.object(engine, "_infer", side_effect=[first, first, second, second])):
            with self.assertRaisesRegex(AudioError, "^inconsistent_speaker$"):
                engine.extract(wav(samples), True)
