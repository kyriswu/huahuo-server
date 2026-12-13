"""Stateless, CPU-only speaker embeddings from short, single-speaker recordings."""

from dataclasses import dataclass
from pathlib import Path
import subprocess

import numpy as np
import sherpa_onnx
import webrtcvad

from model_lock import MODEL_SHA256, verify_model


SAMPLE_RATE = 16_000
MAX_SAMPLES = 30 * SAMPLE_RATE
VAD_FRAME = SAMPLE_RATE * 20 // 1000
MIN_WINDOW = SAMPLE_RATE * 5 // 2
# Conservative veto for clearly dissimilar windows, independent of the identity threshold.
MIN_WINDOW_COSINE = 0.20
MODEL_ID = f"campplus-zh-cn:{MODEL_SHA256}:webrtc20-pool-v1"


class AudioError(ValueError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Embedding:
    vector: list[float]
    duration_ms: int
    speech_ms: int


class DecodeTimeout(Exception):
    """The decoder exceeded its wall-clock budget."""


def decode(audio: bytes) -> np.ndarray:
    # The cache makes M4A files with trailing metadata seekable. No input protocol
    # can open a network URL or a caller-supplied filesystem path.
    # Keep one extra sample to reject long inputs instead of silently truncating.
    command = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
        "-max_alloc", "33554432", "-threads", "1", "-filter_threads", "1",
        "-protocol_whitelist", "cache,pipe", "-format_whitelist", "wav,mov,mp3,aac,ogg,flac",
        "-read_ahead_limit", "-1", "-i", "cache:pipe:0", "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-af", f"aformat=sample_rates={SAMPLE_RATE}:channel_layouts=mono,atrim=end_sample={MAX_SAMPLES + 1}",
        "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
    ]
    try:
        result = subprocess.run(command, input=audio, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=8, check=False)
    except subprocess.TimeoutExpired as exc:
        raise DecodeTimeout() from exc
    if result.returncode or not result.stdout:
        raise AudioError("invalid_audio")
    pcm = np.frombuffer(result.stdout, dtype="<i2")
    if len(pcm) > MAX_SAMPLES:
        raise AudioError("audio_too_long")
    return pcm


def voiced_samples(pcm: np.ndarray) -> np.ndarray:
    # The WebRTC detector is stateful across frames, so each clip uses a fresh instance.
    vad = webrtcvad.Vad(2)
    speech = []
    for start in range(0, pcm.size - VAD_FRAME + 1, VAD_FRAME):
        frame = pcm[start:start + VAD_FRAME]
        if vad.is_speech(frame.tobytes(), SAMPLE_RATE):
            speech.append(frame)
    if not speech:
        raise AudioError("insufficient_audio")
    return np.concatenate(speech)


def unit_vector(vector: np.ndarray, dimension: int) -> np.ndarray:
    if vector.shape != (dimension,) or not np.isfinite(vector).all():
        raise RuntimeError("Invalid speaker model output")
    norm = np.linalg.norm(vector)
    if not np.isfinite(norm) or norm < 1e-8:
        raise RuntimeError("Invalid speaker model output norm")
    return vector / norm


class Engine:
    model_id = MODEL_ID

    def __init__(self, model_path: str | Path):
        verify_model(Path(model_path))
        config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(model_path), provider="cpu", num_threads=1, debug=False,
        )
        if not config.validate():
            raise RuntimeError("Invalid voiceprint model configuration")
        self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        self.dimension = self.extractor.dim
        if self.dimension != 192:
            raise RuntimeError("Unexpected voiceprint model embedding dimension")
        # Materialize the model's execution path before advertising readiness.
        warmup = np.random.default_rng(0).normal(0.0, 0.02, 3 * SAMPLE_RATE)
        self._infer(warmup.astype(np.float32))

    def _infer(self, samples: np.ndarray) -> np.ndarray:
        stream = self.extractor.create_stream()
        stream.accept_waveform(sample_rate=SAMPLE_RATE, waveform=samples)
        stream.input_finished()
        if not self.extractor.is_ready(stream):
            raise RuntimeError("Speaker model not ready for a complete speech window")
        vector = np.asarray(self.extractor.compute(stream), dtype=np.float32)
        return unit_vector(vector, self.dimension)

    def extract(self, audio: bytes, enrollment: bool = False) -> Embedding:
        pcm = decode(audio)
        duration_ms = len(pcm) * 1000 // SAMPLE_RATE
        if enrollment and duration_ms < 10_000:
            raise AudioError("insufficient_audio")
        speech = voiced_samples(pcm)
        speech_ms = len(speech) * 1000 // SAMPLE_RATE
        if speech_ms < (5_000 if enrollment else 3_000):
            raise AudioError("insufficient_audio")
        clipped = (speech <= -32767) | (speech >= 32766)
        if np.count_nonzero(clipped) > 0.02 * speech.size:
            raise AudioError("clipped_audio")

        samples = speech.astype(np.float32) / 32768.0
        windows = np.array_split(samples, max(1, samples.size // MIN_WINDOW))
        vectors = np.stack([self._infer(window) for window in windows])
        if len(windows) > 1 and np.min(vectors @ vectors.T) < MIN_WINDOW_COSINE:
            raise AudioError("inconsistent_speaker")
        pooled = unit_vector(vectors.mean(axis=0), self.dimension)
        return Embedding(pooled.tolist(), duration_ms, speech_ms)
