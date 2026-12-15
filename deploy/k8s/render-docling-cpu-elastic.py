#!/usr/bin/env python3
"""Render the second Docling workload for a separate test ACK CPU pool."""

import argparse
import re
import sys
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primary-pool", required=True)
    parser.add_argument("--elastic-pool", required=True)
    args = parser.parse_args()
    for pool in (args.primary_pool, args.elastic_pool):
        if not re.fullmatch(r"np[a-z0-9]{8,62}", pool):
            parser.error("expected an ACK node pool ID")
    if args.primary_pool == args.elastic_pool:
        parser.error("Docling requires two distinct node pools")

    template = Path(__file__).with_name("docling-cpu.yaml").read_text(encoding="utf-8")
    pool_placeholder = "REPLACE_WITH_TEST_NODE_POOL_ID"
    toleration = "          value: cpu\n"
    if template.count(pool_placeholder) != 1 or template.count(toleration) != 1:
        parser.error("Docling template must specify one node pool and one CPU toleration")
    template = template.replace(pool_placeholder, args.elastic_pool)
    template = template.replace(toleration, "          value: docling-elastic\n")
    # Scope the rename to object names and selectors. Both workloads share the image and runtime Secret.
    template, renamed = re.subn(
        r"(?m)^( +(?:name|app\.kubernetes\.io/name): )docling-cpu(-ingress)?$",
        r"\g<1>docling-cpu-elastic\g<2>",
        template,
    )
    if renamed != 7:
        parser.error("Docling template names and selectors have changed")
    sys.stdout.write(template)


if __name__ == "__main__":
    main()
