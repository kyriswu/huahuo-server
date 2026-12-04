"""Exercise the release entry point against isolated Git, ACR and kube API substitutes."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

HERE = Path(__file__).parent
SHA = "a" * 40
DIGEST = "sha256:" + "b" * 64
REPO = "huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server"
NAME = "huahuo-audio-extractor"
FAKE = r'''#!/usr/bin/env python3
import json, os, pathlib, sys
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
root = pathlib.Path(os.environ["FAKE_STATE"])
scenario = os.environ["FAKE_SCENARIO"]
sha = "a" * 40
digest = "sha256:" + "b" * 64
repo = os.environ["HUAHUO_TEST_ACR_REPOSITORY"]
workload = "huahuo-audio-extractor"
if name == "flock":
    sys.exit(0)
if name == "git":
    if "remote" in args:
        print("git@github.com:kyriswu/huahuo-server.git")
    elif "ls-remote" in args:
        if scenario == "stale" and (root / "built").exists():
            sha = "c" * 40
        print(sha + "\trefs/heads/test")
    elif "archive" in args:
        assert args[-1] == sha + ":services/audio-extractor"
        print("committed extractor archive")
    else:
        sys.exit(2)
    sys.exit(0)
if name == "docker":
    if args[:2] == ["buildx", "build"]:
        assert args[args.index("--target") + 1] == "production"
        assert args[args.index("--platform") + 1] == "linux/arm64"
        assert args[args.index("--tag") + 1] == repo + ":audio-extractor-" + sha
        assert sys.stdin.read() == "committed extractor archive\n"
        (root / "built").touch()
        pathlib.Path(args[args.index("--metadata-file") + 1]).write_text(json.dumps({"containerimage.digest": digest}))
    elif args[:3] == ["buildx", "imagetools", "inspect"]:
        assert args[-1] == repo + ":audio-extractor-" + sha
        if scenario == "changed_digest":
            digest = "sha256:" + "d" * 64
        print("Digest: " + digest)
    else:
        sys.exit(2)
    sys.exit(0)
assert name == "kubectl"
assert args[:3] == ["--context=ack-test", "--namespace=ns-applications", "--request-timeout=12s"]
args = args[3:]
with (root / "calls").open("a") as calls:
    calls.write(json.dumps(args) + "\n")
if args[:2] == ["auth", "can-i"]:
    sys.exit(1 if scenario == "denied_patch" and args[2] == "patch" else 0)
live = root / "deployment.json"
if not live.exists():
    test = {
        "metadata": {"name": workload, "namespace": "ns-applications", "resourceVersion": "7", "generation": 2, "uid": "fixture-uid"},
        "spec": {
            "replicas": 0, "strategy": {"type": "Recreate"},
            "selector": {"matchLabels": {"app.kubernetes.io/name": workload}},
            "template": {"metadata": {"labels": {"app.kubernetes.io/name": workload}}, "spec": {
                "nodeSelector": {"alibabacloud.com/nodepool-id": "permanent-test",
                                 "kubernetes.io/arch": "amd64" if scenario == "wrong_arch" else "arm64",
                                 "kubernetes.io/os": "linux"},
                "serviceAccountName": "sa-huahuo-server",
                "automountServiceAccountToken": False,
                "containers": [{"name": "extractor", "image": "example.invalid/huahuo-audio-extractor:bootstrap",
                                "readinessProbe": {"httpGet": {"path": "/readyz", "port": "http"}},
                                "ports": [{"name": "http", "containerPort": 8080}],
                                "env": [{"name": "CLIENTS_FILE", "value": "/run/extractor/clients.json"}],
                                "volumeMounts": [{"name": "data", "mountPath": "/data"},
                                                 {"name": "clients", "mountPath": "/run/extractor", "readOnly": True}]}],
                "volumes": [{"name": "data", "persistentVolumeClaim": {"claimName": workload + "-data"}},
                            {"name": "clients", "secret": {"secretName": workload + "-clients"}}]
            }}
        }
    }
    live.write_text(json.dumps(test))
if args[:2] == ["get", f"deployment.apps/{workload}"]:
    result = json.loads(live.read_text())
    if result["spec"]["replicas"] == 1 and scenario == "changed_generation":
        result["metadata"]["generation"] += 1
    print(json.dumps(result))
elif args[:2] == ["get", f"service/{workload}"]:
    print(json.dumps({"spec": {"type": "ClusterIP", "selector": {"app.kubernetes.io/name": workload},
                                "ports": [{"name": "http", "port": 8080, "targetPort": "http"}]}}))
elif args[:2] == ["get", f"persistentvolumeclaim/{workload}-data"]:
    print(json.dumps({"status": {"phase": "Pending" if scenario == "pending_volume" else "Bound"},
                      "spec": {"accessModes": ["ReadWriteOnce"]}}))
elif args[:2] == ["patch", f"deployment.apps/{workload}"]:
    dry_run = "--dry-run=server" in args
    if dry_run and scenario == "dry_run_failure":
        sys.exit(1)
    if not dry_run:
        assert json.loads((root / "last_patch").read_text()) == json.loads(pathlib.Path(args[args.index("--patch-file") + 1]).read_text())
    body = pathlib.Path(args[args.index("--patch-file") + 1]).read_text()
    assert json.loads(body) == [
        {"op": "test", "path": "/metadata/resourceVersion", "value": "7"},
        {"op": "replace", "path": "/spec/template/spec/containers/0/image", "value": repo + "@" + digest},
        {"op": "replace", "path": "/spec/replicas", "value": 1},
    ]
    (root / "last_patch").write_text(body)
    result = json.loads(live.read_text())
    result["metadata"]["generation"] += 1
    result["spec"]["replicas"] = 1
    result["spec"]["template"]["spec"]["containers"][0]["image"] = repo + "@" + digest
    result["status"] = dict(observedGeneration=3, replicas=1, updatedReplicas=1, readyReplicas=1, availableReplicas=1)
    if not dry_run:
        live.write_text(json.dumps(result))
    print(json.dumps(result))
else:
    sys.exit(2)
'''


class Release(unittest.TestCase):
    def run_release(self, scenario):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binaries = root / "bin"
            binaries.mkdir()
            for name in ("kubectl", "docker", "git", "flock"):
                executable = binaries / name
                executable.write_text(FAKE)
                executable.chmod(0o755)
            env = dict(os.environ, PATH=f"{binaries}:{os.environ['PATH']}",
                       FAKE_STATE=str(root), FAKE_SCENARIO=scenario,
                       HUAHUO_TEST_ACK_STATE_DIR=str(root / "release"),
                       HUAHUO_TEST_SOURCE_CHECKOUT=str(root / "src"),
                       HUAHUO_TEST_ACK_CONTEXT="ack-test", HUAHUO_TEST_BUILD_PLATFORM="linux/arm64",
                       HUAHUO_TEST_RELEASE_STARTED_AT=str(int(time.time()) - (4500 if scenario == "spent_budget" else 0)),
                       HUAHUO_TEST_ACR_REPOSITORY=REPO)
            result = subprocess.run(["bash", str(HERE / "release-from-node01.sh"), SHA],
                                    env=env, text=True, capture_output=True, timeout=20)
            calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()] if (root / "calls").exists() else []
            state = json.loads((root / "deployment.json").read_text()) if (root / "deployment.json").exists() else None
            built = (root / "built").exists()
            self.assertTrue(result.stdout.strip(), result.stderr)
            return result.returncode, json.loads(result.stdout), calls, state, built

    def test_releases_only_named_deployment_after_server_dry_run(self):
        code, receipt, calls, state, built = self.run_release("ready")
        self.assertEqual(code, 0)
        self.assertEqual(receipt, dict(version=1, lane="audio-extractor", sha=SHA, status="deployed", digest=DIGEST))
        self.assertTrue(built)
        self.assertEqual(state["status"]["observedGeneration"], state["metadata"]["generation"])
        patches = [call for call in calls if call[0] == "patch"]
        self.assertEqual(len(patches), 2)
        self.assertIn("--dry-run=server", patches[0])
        self.assertNotIn("--dry-run=server", patches[1])
        self.assertFalse(any("secret" in " ".join(call) for call in calls))

    def test_denied_patch_never_builds_or_starts_workload(self):
        code, receipt, calls, _, built = self.run_release("denied_patch")
        self.assertNotEqual(code, 0)
        self.assertEqual(receipt["stage"], "authorization")
        self.assertIsNone(receipt["digest"])
        self.assertFalse(built)
        self.assertFalse(any(call[0] == "patch" for call in calls))

    def test_preconditions_prevent_build_or_cluster_write(self):
        for scenario in ("wrong_arch", "pending_volume", "spent_budget"):
            with self.subTest(scenario=scenario):
                code, receipt, calls, _, built = self.run_release(scenario)
                self.assertNotEqual(code, 0)
                self.assertEqual(receipt["stage"], "preflight")
                self.assertFalse(built)
                self.assertFalse(any(call[0] == "patch" for call in calls))

    def test_changed_registry_digest_or_branch_tip_prevents_rollout(self):
        for scenario, stage in (("changed_digest", "build"), ("stale", "preflight")):
            with self.subTest(scenario=scenario):
                code, receipt, calls, _, built = self.run_release(scenario)
                self.assertNotEqual(code, 0)
                self.assertEqual(receipt["stage"], stage)
                self.assertTrue(built)
                self.assertFalse(any(call[0] == "patch" for call in calls))

    def test_newer_deployment_generation_cannot_satisfy_rollout(self):
        code, receipt, _, _, _ = self.run_release("changed_generation")
        self.assertNotEqual(code, 0)
        self.assertEqual(receipt, dict(version=1, lane="audio-extractor", sha=SHA, status="failed",
                                       stage="rollout", digest=DIGEST))

    def test_failed_dry_run_never_mutates_workload(self):
        code, receipt, calls, state, _ = self.run_release("dry_run_failure")
        self.assertNotEqual(code, 0)
        self.assertEqual(receipt["stage"], "rollout")
        self.assertEqual(receipt["digest"], DIGEST)
        self.assertEqual(state["spec"]["replicas"], 0)
        self.assertEqual(len([call for call in calls if call[0] == "patch"]), 1)


if __name__ == "__main__":
    unittest.main()
