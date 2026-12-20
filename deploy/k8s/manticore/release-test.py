#!/usr/bin/env python3
"""Release Manticore on Node01 using an existing authorized Aliyun CLI identity."""
import argparse
import base64
import json
import pathlib
import re
import shlex
import subprocess
import tempfile
import time
import uuid

REGION = "cn-beijing"
ACCOUNT = "1472289886746775"
NODE = "i-2zeaydxol26pp3dxg1ak"
CLUSTER = "c9a2fc630daa742ee85b5d0e2e7bbbaac"
ACR = "cri-mh4e8xf8s1418j8u"
REGISTRY = "huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com"


def cloud(*args, profile=None):
    command = ["aliyun", *args, "--region", REGION]
    if profile:
        command += ["--profile", profile]
    result = subprocess.run(command, capture_output=True, text=True, timeout=90)
    if result.returncode:
        # CLI errors may include request parameters. Do not publish raw
        # authentication or delivery API responses.
        raise RuntimeError(f"Aliyun {args[0]} {args[1]} failed (exit {result.returncode})")
    return json.loads(result.stdout)


def dispatch(script, name, timeout, profile):
    response = cloud(
        "ecs", "RunCommand", "--RegionId", REGION, "--InstanceId.1", NODE,
        "--Type", "RunShellScript", "--ContentEncoding", "Base64",
        "--CommandContent", base64.b64encode(script.encode()).decode(),
        "--Timeout", str(timeout), "--KeepCommand", "false", "--Name", name,
        profile=profile,
    )
    invoke_id = response["InvokeId"]
    print(f"{name}: {invoke_id}", flush=True)
    return invoke_id


def wait_command(invoke_id, timeout, profile, show_output=True):
    deadline = time.monotonic() + timeout
    previous = ""
    while time.monotonic() < deadline:
        response = cloud(
            "ecs", "DescribeInvocationResults", "--RegionId", REGION,
            "--InvokeId", invoke_id, "--InstanceId", NODE,
            "--ContentEncoding", "Base64", profile=profile,
        )
        records = response.get("Invocation", {}).get("InvocationResults", {}).get("InvocationResult", [])
        if records:
            if len(records) != 1:
                raise RuntimeError("Unexpected number of Node01 invocation results")
            row = records[0]
            output = base64.b64decode(row.get("Output") or "").decode(errors="replace")
            if show_output and output != previous:
                print(output[len(previous):] if output.startswith(previous) else output, end="", flush=True)
                previous = output
            status = row.get("InvocationStatus")
            if status in {"Success", "Finished", "Failed", "Stopped", "Timeout", "Cancelled", "Error"}:
                if status not in {"Success", "Finished"} or row.get("ExitCode") != 0:
                    raise RuntimeError(f"Node01 invocation {invoke_id} {status}, exit {row.get('ExitCode')}")
                return output
        time.sleep(3)
    raise TimeoutError(f"Invocation {invoke_id} is still running; inspect its status before retrying")


def deliver(stage, public_cert, profile):
    kube = cloud(
        "cs", "DescribeClusterUserKubeconfig", "--ClusterId", CLUSTER,
        "--PrivateIpAddress", "true", "--TemporaryDurationMinutes", "60", profile=profile,
    )
    acr = cloud("cr", "GetAuthorizationToken", "--InstanceId", ACR, "--ExpiresInHours", "1", profile=profile)
    username = acr.get("TempUsername") or acr.get("tempUsername")
    token = acr.get("AuthorizationToken") or acr.get("authorizationToken")
    if not (kube.get("config") and username and token):
        raise RuntimeError("Temporary credentials could not be issued")
    bundle = json.dumps({"kubeconfig": kube["config"], "acrUser": username, "acrToken": token}).encode()
    with tempfile.TemporaryDirectory() as directory:
        cert = pathlib.Path(directory) / "node01-public.pem"
        cert.write_text(public_cert + "\n")
        encrypted = subprocess.run(
            ["openssl", "cms", "-encrypt", "-binary", "-aes256", "-outform", "DER", str(cert)],
            input=bundle, capture_output=True, check=True,
        ).stdout
    # Cloud Assistant retains file-delivery content. Upload ciphertext only;
    # the decryption key exists only in the private /run directory on Node01.
    response = cloud(
        "ecs", "SendFile", "--RegionId", REGION, "--InstanceId.1", NODE,
        "--TargetDir", stage, "--Name", "bundle.der", "--ContentType", "Base64",
        "--Content", base64.b64encode(encrypted).decode(), "--FileMode", "0600",
        "--FileOwner", "root", "--FileGroup", "root", "--Overwrite", "false",
        "--Timeout", "60", profile=profile,
    )
    invoke_id = response["InvokeId"]
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        result = cloud(
            "ecs", "DescribeSendFileResults", "--RegionId", REGION,
            "--InvokeId", invoke_id, "--InstanceId", NODE, profile=profile,
        )
        records = result.get("Invocations", {}).get("Invocation", [])
        if records:
            phase = records[0].get("InvocationStatus")
            if phase == "Success":
                print("Encrypted temporary credentials delivered to Node01.", flush=True)
                return
            if phase in {"Failed", "PartialFailed", "Cancelled", "Timeout"}:
                raise RuntimeError(f"Encrypted credential delivery {phase}")
        time.sleep(3)
    raise TimeoutError("Encrypted credential delivery has not finished")


def release_script(stage, sha, backup_dir):
    # Each interpolation is shell-quoted, including an operator-chosen path.
    backup = f"export HUAHUO_MANTICORE_BACKUP_DIR={shlex.quote(backup_dir)}" if backup_dir else ""
    return f"""#!/bin/bash
set -euo pipefail
umask 077
stage={shlex.quote(stage)}
sha={shlex.quote(sha)}
trap 'rm -rf -- "$stage"' EXIT
openssl cms -decrypt -binary -inform DER -inkey "$stage/private.pem" \\
  -recip "$stage/public.pem" -in "$stage/bundle.der" -out "$stage/bundle.json"
rm -- "$stage/private.pem" "$stage/bundle.der"
jq -er '.kubeconfig' "$stage/bundle.json" >"$stage/kubeconfig"
export KUBECONFIG="$stage/kubeconfig"
export HUAHUO_TEST_ACK_CONTEXT=$(kubectl config current-context)
export DOCKER_CONFIG="$stage/docker"
mkdir -m 0700 "$DOCKER_CONFIG"
jq -er '.acrToken' "$stage/bundle.json" | docker login {REGISTRY} \\
  --username "$(jq -er '.acrUser' "$stage/bundle.json")" --password-stdin
rm -- "$stage/bundle.json"
{backup}
source=/opt/huahuo-test-ack/source
case "$(git -C "$source" remote get-url origin)" in
  https://github.com/kyriswu/huahuo-server|https://github.com/kyriswu/huahuo-server.git|git@github.com:kyriswu/huahuo-server.git|ssh://git@github.com/kyriswu/huahuo-server.git) ;;
  *) echo 'Unexpected Server source remote'; exit 1 ;;
esac
git -C "$source" fetch --quiet --no-tags --no-write-fetch-head origin '+refs/heads/test:refs/manticore-release/test'
[[ "$(git -C "$source" rev-parse --verify refs/manticore-release/test)" == "$sha" ]]
root=/opt/huahuo-manticore-test-release
install -d -m 0700 "$root" "$root/worktrees"
checkout="$root/worktrees/$sha"
if [[ ! -d "$checkout" ]]; then git -C "$source" worktree add --quiet --detach "$checkout" "$sha"; fi
cd "$checkout"
bash deploy/k8s/manticore/release-from-node01.sh "$sha"
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sha", help="Full reviewed origin/test commit SHA")
    parser.add_argument("--profile", help="Existing Aliyun CLI profile; defaults to current identity")
    parser.add_argument("--backup-dir", help="Existing protected backup directory on Node01, needed for upgrades")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-f0-9]{40}", args.sha):
        parser.error("expected full lowercase Git commit SHA")
    if args.backup_dir and not args.backup_dir.startswith("/"):
        parser.error("backup directory must be an absolute Node01 path")
    identity = cloud("sts", "GetCallerIdentity", profile=args.profile)
    if identity.get("AccountId") != ACCOUNT:
        raise RuntimeError("Active Aliyun identity is not the authorized test account")

    stage = "/run/huahuo-manticore-release-" + uuid.uuid4().hex
    qstage = shlex.quote(stage)
    setup = f"""#!/bin/bash
set -euo pipefail
umask 077
mkdir -m 0700 -- {qstage}
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 1 -subj /CN=huahuo-manticore-release \\
  -keyout {qstage}/private.pem -out {qstage}/public.pem >/dev/null 2>&1
cat {qstage}/public.pem
"""
    release_dispatched = False
    try:
        key_id = dispatch(setup, "huahuo-manticore-key", 60, args.profile)
        output = wait_command(key_id, 90, args.profile, show_output=False)
        cert = re.search(r"-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----", output)
        if not cert:
            raise RuntimeError("Node01 ephemeral public certificate missing")
        deliver(stage, cert.group(), args.profile)
        # If the dispatch request loses its response, the command may still
        # have started. Its own EXIT trap then owns credential cleanup.
        release_dispatched = True
        release_id = dispatch(release_script(stage, args.sha, args.backup_dir),
                              "huahuo-manticore-release", 1200, args.profile)
        wait_command(release_id, 1260, args.profile)
    finally:
        # The running release owns cleanup once dispatched. Do not interfere
        # with it if the local caller loses network access or times out.
        if not release_dispatched:
            cleanup = dispatch(f"#!/bin/bash\nrm -rf -- {qstage}\n", "huahuo-manticore-cleanup", 60, args.profile)
            wait_command(cleanup, 90, args.profile, show_output=False)


if __name__ == "__main__":
    main()
