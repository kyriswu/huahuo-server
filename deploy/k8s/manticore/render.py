#!/usr/bin/env python3
"""Render an environment's Manticore bundle locally with its locked image."""

from __future__ import annotations

import argparse
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent
IMAGE = re.compile(
    r"[a-z0-9][a-z0-9.:-]*/[a-z0-9][a-z0-9._/-]*"
    r"(?::[A-Za-z0-9_.-]+)?@(sha256:[0-9a-f]{64})"
)
UPSTREAM = re.compile(
    r"docker\.io/manticoresearch/manticore:\d+\.\d+\.\d+@(sha256:[0-9a-f]{64})"
)


def render(environment: str, image: str) -> tuple[dict[str, str], str]:
    profile = ROOT / "environments" / environment
    pin = UPSTREAM.fullmatch((profile / "image.lock").read_text().strip())
    requested = IMAGE.fullmatch(image)
    if pin is None or requested is None or pin.group(1) != requested.group(1):
        raise ValueError("Image must use the digest locked for the selected environment")

    # Preserve the digest algorithm of the existing Node01 deployment.
    config = hashlib.sha256()
    for file in (
        profile / "manticore.conf",
        ROOT / "base/admin-sql.sh",
        ROOT / "base/bootstrap-auth.sh",
    ):
        config.update(file.read_bytes())
    config_sha = config.hexdigest()
    kustomize = ["kubectl", "kustomize"] if shutil.which("kubectl") else ["kustomize", "build"]
    bundle = subprocess.run(
        [*kustomize, str(profile)],
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    ).stdout
    for placeholder, value in (
        ("example.invalid/manticore:replace-me", image),
        ("CONFIG_SHA", config_sha),
    ):
        if bundle.count(placeholder) != 1:
            raise ValueError(f"Expected exactly one {placeholder} in the rendered bundle")
        bundle = bundle.replace(placeholder, value)

    # Kustomize serializes each document with a top-level kind and separator.
    # Preserve the release order: access/storage first, then configuration
    # and the workload. In test, the latter two wait for the offline backup.
    stages = {"prerequisites.yaml": [], "config.yaml": [], "statefulset.yaml": []}
    for document in re.split(r"(?m)^---\n", bundle):
        kind = re.search(r"(?m)^kind: (\w+)$", document)
        if kind is None:
            raise ValueError("Rendered document is missing its Kubernetes kind")
        stage = {"ConfigMap": "config.yaml", "StatefulSet": "statefulset.yaml"}.get(
            kind.group(1), "prerequisites.yaml"
        )
        stages[stage].append(document)
    if not stages["prerequisites.yaml"] or len(stages["config.yaml"]) != 1 or len(stages["statefulset.yaml"]) != 1:
        raise ValueError("Expected prerequisites, one ConfigMap and one StatefulSet")
    return {name: "---\n".join(documents) for name, documents in stages.items()}, config_sha


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("environment", choices=("test", "production"))
    parser.add_argument("--image", required=True, help="OCI image reference using the environment's locked digest")
    parser.add_argument("--output-dir", type=Path, help="Existing directory for the staged manifests and config-sha")
    args = parser.parse_args()
    try:
        stages, config_sha = render(args.environment, args.image)
        if args.output_dir:
            for filename, content in stages.items():
                (args.output_dir / filename).write_text(content)
            (args.output_dir / "config-sha").write_text(config_sha + "\n")
        else:
            sys.stdout.write("---\n".join(stages.values()))
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"manticore: {error}\n")


if __name__ == "__main__":
    main()
