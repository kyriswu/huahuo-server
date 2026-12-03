"""Pinned sherpa-onnx CPU speaker model, checked both at build and load."""

import hashlib
import os
import shutil
import sys
import tempfile
import urllib.request
from pathlib import Path


MODEL_NAME = "3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"
MODEL_SHA256 = "e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25"
MODEL_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    f"speaker-recongition-models/{MODEL_NAME}"
)


def verify_model(path: Path) -> None:
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    if digest != MODEL_SHA256:
        raise ValueError("CAM++ model SHA-256 mismatch")


def download_model(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as temporary:
        staged = Path(temporary) / "model.onnx"
        with urllib.request.urlopen(MODEL_URL, timeout=60) as source, staged.open("wb") as output:
            shutil.copyfileobj(source, output)
        verify_model(staged)
        os.replace(staged, path)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python model_lock.py /path/to/model.onnx")
    download_model(Path(sys.argv[1]))
