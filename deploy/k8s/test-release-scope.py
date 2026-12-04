"""Classify a tested commit using the same paths as the protected Actions runner."""
import json
import os
import re
import subprocess
import sys

SERVICE = "services/voiceprint/"
CONTROL = "deploy/k8s/voiceprint/"
WORKFLOW = ".github/workflows/voiceprint-ci.yml"
AUDIO_WORKFLOW = ".github/workflows/audio-extractor-ci.yml"
AUDIO_SERVICE = "services/audio-extractor/"
PLAN = "scripts/release/plan.json"
FILES = {SERVICE + name for name in (
    ".dockerignore", "Dockerfile", "MODEL-NOTICE", "README.md", "requirements.txt", "requirements-linux.lock", "k8s.yaml",
    "app.py", "engine.py", "matching.py", "model_lock.py",
    "test_app.py", "test_build_sources.py", "test_engine.py", "test_matching.py", "test_smoke.py",
)}


def release_scope(changes):
    paths = {path for pair in changes for path in pair}
    if AUDIO_WORKFLOW in paths or any(path.startswith(AUDIO_SERVICE) for path in paths):
        for new, previous in changes:
            if new.startswith(AUDIO_SERVICE) and previous.startswith(AUDIO_SERVICE):
                continue
            if new == previous and new in {AUDIO_WORKFLOW, "README.md"}:
                continue
            if new.startswith("docs/") and previous.startswith("docs/"):
                continue
            return "mixed-audio-extractor"
        return "audio-extractor"
    if PLAN in paths or not any(path.startswith((SERVICE, CONTROL)) or path == WORKFLOW for path in paths):
        return "server"
    for new, previous in changes:
        if new in FILES and previous in FILES:
            continue
        if new == previous == WORKFLOW or (new.startswith("docs/") and previous.startswith("docs/")):
            continue
        return "mixed"
    return "voiceprint"


def git_scope(repository, sha):
    if not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("expected exact Git commit")
    git = ["git", "-C", repository]
    parents = subprocess.check_output([*git, "show", "-s", "--format=%P", sha]).split()
    if not parents:
        raise ValueError("candidate has no base")
    data = subprocess.check_output([*git, "diff", "--no-ext-diff", "--no-textconv", "--find-renames",
                                    "--name-status", "-z", parents[0], sha, "--"])
    fields = iter(os.fsdecode(data).split("\0")[:-1])
    changes = []
    for status in fields:
        path = next(fields)
        if re.fullmatch(r"[RC][0-9]+", status):
            changes.append((next(fields), path))
        elif status in {"A", "D", "M", "T"}:
            changes.append((path, path))
        else:
            raise ValueError("unsupported change status")
    scope = release_scope(changes)
    if scope == "voiceprint" and len(parents) != 2:
        raise ValueError("voiceprint release requires a two-parent test merge")
    return scope


if __name__ == "__main__":
    if len(sys.argv) == 1:
        print(release_scope(json.load(sys.stdin)))
    elif len(sys.argv) == 3:
        print(git_scope(sys.argv[1], sys.argv[2]))
    else:
        raise SystemExit("expected a JSON file list on stdin or a repository and exact commit")
