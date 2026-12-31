"""Pinned sherpa-onnx CPU speaker model, checked both at build and load."""

import hashlib
import http.client
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request


MODEL_NAME = "3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"
MODEL_SHA256 = "e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25"
MODEL_SOURCES = {
    "official": f"https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/{MODEL_NAME}",
    "beijing": (
        "https://hf-mirror.com/csukuangfj/speaker-embedding-models/resolve/"
        f"a8055d6daef723a6a4ecf4de233708575bf4994f/{MODEL_NAME}"
    ),
}


def verify_model(path: Path) -> None:
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    if digest != MODEL_SHA256:
        raise ValueError("CAM++ model SHA-256 mismatch")


def download_model(path: Path, build_source: str = "official") -> None:
    if build_source not in MODEL_SOURCES:
        raise ValueError("Unknown voiceprint build source")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as temporary:
        staged = Path(temporary) / "model.onnx"
        for attempt in range(2):
            try:
                with urllib.request.urlopen(MODEL_SOURCES[build_source], timeout=20) as source, staged.open("wb") as output:
                    shutil.copyfileobj(source, output)
                break
            except urllib.error.HTTPError as error:
                reason = f"HTTP {error.code}"
                retryable = error.code in (408, 429) or 500 <= error.code < 600
                error.close()
            except (urllib.error.URLError, ConnectionError, TimeoutError, http.client.IncompleteRead) as error:
                reason = type(getattr(error, "reason", error)).__name__
                retryable = True
            if not retryable or attempt:
                raise RuntimeError(f"CAM++ download from {build_source} failed: {reason}")
            print(f"CAM++ download from {build_source}: {reason}; retrying once", file=sys.stderr)
            time.sleep(1)
        verify_model(staged)
        os.replace(staged, path)


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Usage: python model_lock.py /path/to/model.onnx [official|beijing]")
    download_model(Path(sys.argv[1]), *sys.argv[2:])
