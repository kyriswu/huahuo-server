#!/usr/bin/env python3
"""Render a single release workload with an immutable OCI image reference."""

import argparse
import json
import re
import sys
from pathlib import Path


def production_dependencies(template: str, role: str) -> str:
    if role not in ("api", "worker", "scheduler", "admin"):
        return template

    values = {"REDIS_KEY_PREFIX": "huahuo-online"}
    secret_keys = ()
    if role in ("api", "worker"):
        secret_keys = ("MILVUS_ADDRESS", "ZILLIZ_ENDPOINT")
        values.update({
            "HUAHUO_AGENT_BASE_URL": "http://huahuo-agent:4111",
            "MILVUS_TLS": "true",
            "MILVUS_DATABASE": "huahuo_online",
            "VOICEPRINT_MILVUS_DATABASE": "huahuo_online",
        })
        # Replace the test endpoint rather than emitting duplicate Kubernetes env entries.
        template, count = re.subn(r'(?m)^            - name: ZILLIZ_ENDPOINT\n              value: "[^"\n]+"\n', "", template)
        if count != 1:
            raise SystemExit("Expected exactly one Zilliz endpoint")
    if role == "admin":
        values.update({
            "HUAHUO_AUTH_URL": "https://auth.hzkeyouxiang.cn",
            "HUAHUO_AUTH_PUBLIC_ORIGIN": "https://auth.hzkeyouxiang.cn",
            "HUAHUO_AUTH_ENVIRONMENT": "production",
        })
    env = "          env:\n"
    if template.count(env) != 1 or any(f"name: {key}\n" in template for key in (*values, *secret_keys)):
        raise SystemExit(f"Unexpected {role} dependency configuration")
    entries = "".join(
        f"            - name: {key}\n              value: {json.dumps(value)}\n"
        for key, value in values.items()
    )
    for key in secret_keys:
        entries += (f"            - name: {key}\n"
                    "              valueFrom:\n"
                    "                secretKeyRef:\n"
                    "                  name: huahuo-api-env\n"
                    f"                  key: {key}\n")
    return template.replace(env, env + entries)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", choices=("api", "worker", "scheduler", "admin", "h5", "web", "migrate"))
    parser.add_argument("--image", required=True)
    parser.add_argument("--environment", choices=("test", "production"), default="test")
    args = parser.parse_args()

    image_pattern = (
        r"[a-z0-9][a-z0-9.:-]*/[a-z0-9][a-z0-9._/-]*"
        r"(?::[A-Za-z0-9_.-]+)?@sha256:[0-9a-f]{64}"
    )
    if re.fullmatch(image_pattern, args.image) is None:
        parser.error("--image must be a registry/repository reference pinned to a sha256 digest")

    filename = "migrate-job.yaml" if args.role == "migrate" else f"{args.role}.yaml"
    root = Path(__file__).resolve().parent
    template = (root / "manifests" / filename).read_text(encoding="utf-8")
    placeholder = "huahuo-server:replace-me"
    if template.count(placeholder) != 1:
        parser.exit(1, f"{filename} must have exactly one image placeholder\n")
    template = template.replace(placeholder, args.image)
    if args.environment == "production":
        template = re.sub(r"(name: APP_ENV(?:,|\n)\s*value: )test\b", r"\1production", template)
        template = template.replace("https://h5-test.hzkeyouxiang.cn", "https://h5.huahuoai.net")
        template = production_dependencies(template, args.role)
        public_hosts = template.replace("https://auth.hzkeyouxiang.cn", "")
        if "value: production" not in template or "hzkeyouxiang.cn" in public_hosts:
            parser.exit(1, "Invalid production workload environment\n")
    if args.role == "migrate":
        program = (root / "migrate-with-runtime-grants.mjs").read_text(encoding="utf-8")
        program = program.replace("__HUAHUO_RELEASE_ENVIRONMENT__", args.environment)
        grants = (root / "shared-runtime-grants.sql").read_text(encoding="utf-8")
        program_placeholder = "__HUAHUO_ACK_MIGRATE_COMMAND__"
        grants_placeholder = '"__HUAHUO_RUNTIME_GRANTS_SQL__"'
        if template.count(program_placeholder) != 1 or program.count(grants_placeholder) != 1:
            parser.exit(1, "migrate Job must include its command and SQL placeholders exactly once\n")
        program = program.replace(grants_placeholder, json.dumps(grants))
        command = json.dumps(["node", "--input-type=module", "-e", program])
        template = template.replace(program_placeholder, command)
    sys.stdout.write(template)


if __name__ == "__main__":
    main()
