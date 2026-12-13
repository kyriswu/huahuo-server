"""Render the installed, reviewed objects without loading candidate manifests."""

import re
import sys
from pathlib import Path


def render(template, destination, image, pool, arch):
    if not re.fullmatch(r"[a-z0-9][a-z0-9./_-]*@sha256:[0-9a-f]{64}", image):
        raise ValueError("invalid immutable image")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}", pool) or arch not in ("arm64", "amd64"):
        raise ValueError("invalid node selector")

    docs = {}
    for part in re.split(r"(?m)^---\s*$", template.read_text()):
        kind = re.search(r"(?m)^kind: (NetworkPolicy|Deployment|Service|HorizontalPodAutoscaler)$", part)
        if not kind or kind[1] in docs:
            raise ValueError("unexpected or duplicate object")
        if not re.search(r"(?m)^metadata:\n  name: huahuo-voiceprint\n  namespace: ns-applications$", part):
            raise ValueError("unexpected resource identity")
        docs[kind[1]] = part.strip() + "\n"

    if docs.keys() != {"Deployment", "NetworkPolicy", "Service", "HorizontalPodAutoscaler"}:
        raise ValueError("unexpected voiceprint object set")
    deployment = docs["Deployment"]
    pool_line = "        alibabacloud.com/nodepool-id: REPLACE_WITH_ALWAYS_ON_NODE_POOL_ID"
    image_line = "          image: huahuo-voiceprint:replace-me"
    if deployment.count(pool_line) != 1 or deployment.count(image_line) != 1:
        raise ValueError("installation template has unexpected placeholders")
    docs["Deployment"] = deployment.replace(image_line, "          image: " + image).replace(
        pool_line,
        f"        alibabacloud.com/nodepool-id: {pool}\n        kubernetes.io/arch: {arch}",
    )
    for kind, spec in docs.items():
        (destination / f"{kind}.yaml").write_text(spec)


if __name__ == "__main__":
    render(Path(sys.argv[1]), Path(sys.argv[2]), *sys.argv[3:])
