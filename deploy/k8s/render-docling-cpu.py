#!/usr/bin/env python3
"""Render two independently addressed Docling Pods in the same test ACK pool."""

import argparse
import re
import sys
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node-pool", required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"np[a-z0-9]{8,62}", args.node_pool):
        parser.error("expected an ACK node pool ID")

    template = Path(__file__).with_name("docling-cpu.yaml").read_text(encoding="utf-8")
    pool_placeholder = "REPLACE_WITH_TEST_NODE_POOL_ID"
    if template.count(pool_placeholder) != 1:
        parser.error("Docling template must specify one node pool")
    first = template.replace(pool_placeholder, args.node_pool)
    second, renamed = re.subn(
        r"(?m)^( +(?:name|app\.kubernetes\.io/name): )docling-cpu(-ingress)?$",
        r"\g<1>docling-cpu-elastic\g<2>",
        first,
    )
    if renamed != 7:
        parser.error("Docling template names and selectors have changed")
    sys.stdout.write(first + "---\n" + second)


if __name__ == "__main__":
    main()
