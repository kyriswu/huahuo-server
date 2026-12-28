"""Print only a fixed build-step category from a private Node01 release log."""
import json
import os
from pathlib import Path
import re
import stat
import sys

REASONS = {"apt", "pip", "python-base", "model", "acr-push", "digest", "other"}
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def category(line):
    if re.search(r"\bapt-get\s+(update|install)\b", line):
        return "apt"
    if re.search(r"\bpip(?:3)?\s+install\b", line):
        return "pip"
    if re.search(r"\bpython(?:3)?\s+[^\n]*model_lock\.py\b", line) or "cam++ model sha-256 mismatch" in line:
        return "model"
    if re.search(r"(metadata for|resolve|from)\b.*(?:docker\.io/library/|library/)?python:[\w.-]+", line):
        return "python-base"
    if re.search(r"(failed to push|push access denied|pushing (?:layers|manifest))\b", line):
        return "acr-push"
    return None


def classify(log):
    steps, failures = {}, set()
    for raw in log.splitlines():
        line = ANSI.sub("", raw).lower()
        if line in {"voiceprint: invalid build digest", "voiceprint: tag and recorded digest disagree"}:
            return "digest"
        tagged = re.match(r"^#(\d+) (.*)$", line)
        if tagged:
            step, message = tagged.groups()
            if message.startswith("[") or message.startswith("pushing "):
                identified = category(message)
                if identified:
                    steps[step] = identified
            if message.startswith("error:") and not re.search(r"\b(cancelled|canceled)\b", message):
                failures.add(category(message) or steps.get(step, "other"))
        elif line.startswith("error: failed to solve:") or line.startswith("error: failed to build:"):
            identified = category(line)
            if identified:
                failures.add(identified)
    return next(iter(failures)) if len(failures) == 1 else "other"


def log_text(path):
    # BuildKit can generate very large logs. The header identifies step IDs and
    # the tail preserves final errors. Incomplete evidence yields "other".
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("not a regular log")
        if info.st_size <= 2 * 1024 * 1024:
            data = stream.read(2 * 1024 * 1024)
        else:
            head = stream.read(128 * 1024).rsplit(b"\n", 1)[0]
            stream.seek(-1024 * 1024, os.SEEK_END)
            tail = stream.read(1024 * 1024).partition(b"\n")[2]
            data = head + b"\n" + tail
    return data.decode("utf-8", "replace")


def run(mode, directory, sha, name=None):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("invalid commit")
    filename = re.compile(r"verify\." + sha + r"\.[A-Za-z0-9]{6}").fullmatch
    directory = Path(directory)
    if mode == "current" and name and filename(name):
        return classify(log_text(directory / name))
    if mode != "previous" or name:
        raise ValueError("invalid mode")
    entries = []
    with os.scandir(directory) as paths:
        for entry in paths:
            if filename(entry.name) and entry.is_file(follow_symlinks=False):
                entries.append((entry.stat(follow_symlinks=False).st_mtime_ns, entry.path))
    for _, path in sorted(entries, reverse=True):
        try:
            log = log_text(path)
            marker = json.loads(log.rstrip().rsplit("\n", 1)[-1])
            required = {"version", "sha", "status", "stage", "digest"}
            if not isinstance(marker, dict) or not required <= marker.keys() <= required | {"reason", "previousBuildSha", "previousBuildReason"}:
                continue
            if (type(marker["version"]) is not int or marker["version"] != 1 or marker["sha"] != sha or
                    marker["status"] != "failed" or marker["stage"] != "build"):
                continue
            if marker["digest"] is not None and not re.fullmatch(r"sha256:[0-9a-f]{64}", str(marker["digest"])):
                continue
            if any(not isinstance(marker[key], str) or marker[key] not in REASONS
                   for key in ("reason", "previousBuildReason") if key in marker):
                continue
            if ("previousBuildSha" in marker) != ("previousBuildReason" in marker):
                continue
            if "previousBuildSha" in marker and not re.fullmatch(r"[0-9a-f]{40}", str(marker["previousBuildSha"])):
                continue
            return marker.get("reason") or classify(log)
        except (OSError, ValueError):
            continue
    return "none"


if __name__ == "__main__":
    try:
        print(run(*sys.argv[1:]))
    except (OSError, TypeError, ValueError):
        raise SystemExit(1)
