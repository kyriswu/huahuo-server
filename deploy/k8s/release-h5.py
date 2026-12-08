#!/usr/bin/env python3
"""Create or update the H5 container using the already verified Server digest."""
import argparse
import copy
import importlib.util
import json
import re
import sys
import time
from pathlib import Path

spec = importlib.util.spec_from_file_location("server_release", Path(__file__).with_name("verify-candidate.py"))
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


def optional_resource(context, resource):
    raw = server.kubectl(context, f"read {resource}", "get", resource, "--ignore-not-found", "-o", "json")
    return server.parse_object(raw, resource) if raw.strip() else None


def prepare(context, image):
    workload = server.read_workload(context, "h5", image)
    existing = optional_resource(context, "deployment/huahuo-h5")
    if existing:
        container, = existing["spec"]["template"]["spec"]["containers"]
        pod = existing["spec"]["template"]["spec"]
        expected = workload["spec"]["template"]["spec"]
        candidate = expected["containers"][0]
        if (not server.deployment_ready(existing) or existing["metadata"].get("deletionTimestamp")
                or not existing["metadata"].get("uid") or existing["metadata"].get("namespace") != server.NAMESPACE
                or existing["spec"]["selector"] != workload["spec"]["selector"]
                or container["name"] != "h5" or container.get("env") != candidate["env"]
                or container.get("envFrom") or pod.get("initContainers") or pod.get("volumes")
                or container.get("command") != candidate["command"]
                or pod.get("serviceAccountName") != expected["serviceAccountName"]
                or pod.get("automountServiceAccountToken") is not False
                or not re.fullmatch(r"[^@\s]+@sha256:[a-f0-9]{64}", container["image"])):
            raise server.VerificationError("existing H5 Deployment drifted from the reviewed controls")
        server.patch_image(context, "h5", existing, image, dry_run=True)
    else:
        server.kubectl(context, "dry run H5 Deployment", "create", "--dry-run=server", "-f", "-",
                       source=json.dumps(workload))
    resources = []
    for filename, resource in (("h5-service.yaml", "service/huahuo-h5"),
                               ("h5-network-policy.yaml", "networkpolicy/huahuo-h5-http")):
        source = (Path(__file__).parent / "manifests" / filename).read_text()
        rendered = server.kubectl(context, f"parse {resource}", "create", "--dry-run=client", "--validate=false",
                                  "-o", "json", "-f", "-", source=source)
        candidate = server.parse_object(rendered, resource)
        live = optional_resource(context, resource)
        if live:
            actual = copy.deepcopy(live["spec"])
            if resource.startswith("service/"):
                # ClusterIP and IP-family defaults are owned by Kubernetes.
                actual = {key: actual.get(key) for key in ("type", "selector", "ports")}
                if live["spec"].get("externalIPs"):
                    raise server.VerificationError("H5 Service must remain cluster internal")
            if actual != candidate["spec"]:
                raise server.VerificationError(f"{resource} drifted from the reviewed controls")
        else:
            server.kubectl(context, f"dry run {resource}", "create", "--dry-run=server", "-f", "-", source=source)
            resources.append(source)
    return workload, existing, resources


def release(context, image, *, check_only=False):
    workload, existing, resources = prepare(context, image)
    if check_only:
        return
    for source in resources:
        server.kubectl(context, "create H5 networking resource", "create", "-f", "-", source=source)
    if existing:
        update(context, existing, image)
    else:
        server.kubectl(context, "create H5 Deployment", "create", "-f", "-", source=json.dumps(workload))
        wait_initial(context, image)
    print("H5 digest ready; Service huahuo-h5.ns-applications.svc.cluster.local:3000", flush=True)


def wait_initial(context, image):
    deadline = time.monotonic() + 180
    while True:
        deployment = server.get_deployment(context, "h5", timeout=server.remaining_rollout_time(deadline))
        if not server.pod_uses_image(deployment["spec"]["template"], "h5", image):
            raise server.VerificationError("H5 Deployment image changed during first readiness check")
        if server.deployment_ready(deployment):
            return
        time.sleep(min(2, server.remaining_rollout_time(deadline)))


def update(context, existing, image):
    import time
    deadline = time.monotonic() + 180
    pods = server.deployment_pods(context, "h5", existing)
    old_uids = {pod["metadata"]["uid"] for pod in pods if not server.pod_uses_image(pod, "h5", image)}
    updated = existing
    if not server.pod_uses_image(existing["spec"]["template"], "h5", image):
        updated = server.patch_image(context, "h5", existing, image)
    server.wait_for_rollout(context, "h5", updated, image, old_uids, deadline)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--context", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--check-only", action="store_true")
    args = parser.parse_args()
    try:
        release(args.context, args.image, check_only=args.check_only)
    except (server.VerificationError, KeyError, TypeError, ValueError, IndexError):
        print("H5 release failed; inspect the private release log before retrying", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
