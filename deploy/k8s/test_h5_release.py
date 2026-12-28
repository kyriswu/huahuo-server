import copy
import importlib.util
import json
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("h5_release", Path(__file__).with_name("release-h5.py"))
h5 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h5)
IMAGE = "registry.example/huahuo/server@sha256:" + "a" * 64


def workload():
    return {"kind": "Deployment", "metadata": {"name": "huahuo-h5", "namespace": h5.server.NAMESPACE,
            "uid": "h5-uid", "generation": 1}, "spec": {"replicas": 1,
            "selector": {"matchLabels": {"app.kubernetes.io/component": "h5"}},
            "template": {"spec": {"serviceAccountName": "sa-huahuo-server", "automountServiceAccountToken": False,
                "containers": [{"name": "h5", "image": IMAGE, "command": ["node", "dist/entrypoints/h5.js"],
                    "env": [{"name": "SERVICE_ROLE", "value": "h5"}]}]}}},
            "status": {"observedGeneration": 1, "replicas": 1, "updatedReplicas": 1, "availableReplicas": 1}}


class H5ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.live = None
        self.network = {}
        self.patches = [patch.object(h5.server, "read_workload", return_value=workload()),
                        patch.object(h5.server, "kubectl", side_effect=self.kubectl)]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)

    def kubectl(self, context, operation, *args, **kwargs):
        self.assertEqual(context, "test-ack")
        self.events.append((args, kwargs))
        if args[0] == "get":
            live = self.live if args[1] == "deployment/huahuo-h5" else self.network.get(args[1])
            return json.dumps(live) if live else ""
        if "--dry-run=client" in args:
            service = "Service" if "service/" in operation else "NetworkPolicy"
            return json.dumps({"kind": service, "spec": {"type": "ClusterIP", "selector": {}, "ports": []}})
        return "{}"

    def test_preflight_is_read_only(self):
        h5.release("test-ack", IMAGE, check_only=True)
        self.assertTrue(self.events)
        self.assertTrue(all(args[0] == "get" or any(arg.startswith("--dry-run=") for arg in args)
                            for args, _ in self.events))

    def test_first_release_creates_service_policy_and_deployment(self):
        with patch.object(h5, "wait_initial") as ready:
            h5.release("test-ack", IMAGE)
            ready.assert_called_once_with("test-ack", IMAGE, "h5")
        writes = [args for args, _ in self.events if args[0] == "create" and not any(arg.startswith("--dry-run=") for arg in args)]
        self.assertEqual(len(writes), 3)
        self.assertFalse(any(args[0] in ("list", "watch", "rollout") for args, _ in self.events))

    def test_web_first_release_uses_only_web_resources(self):
        with patch.object(h5, "wait_initial") as ready:
            h5.release("test-ack", IMAGE, role="web")
            ready.assert_called_once_with("test-ack", IMAGE, "web")
        reads = [args[1] for args, _ in self.events if args[0] == "get"]
        self.assertEqual(reads, ["deployment/huahuo-web", "service/huahuo-web", "networkpolicy/huahuo-web-http"])

    def test_existing_release_preflights_immutable_image_patch(self):
        self.live = workload()
        with patch.object(h5.server, "patch_image") as image_patch:
            h5.release("test-ack", IMAGE, check_only=True)
            image_patch.assert_called_once_with("test-ack", "h5", self.live, IMAGE, dry_run=True)

    def test_rejects_backend_secret_injection_without_writes(self):
        self.live = workload()
        self.live["spec"]["template"]["spec"]["containers"][0]["envFrom"] = [{"secretRef": {"name": "huahuo-admin-env"}}]
        with self.assertRaises(h5.server.VerificationError):
            h5.release("test-ack", IMAGE)
        self.assertFalse(any(args[0] in ("create", "patch") and not any(arg.startswith("--dry-run=") for arg in args)
                             for args, _ in self.events))

    def test_rejects_unready_existing_container(self):
        self.live = copy.deepcopy(workload())
        self.live["status"]["availableReplicas"] = 0
        with self.assertRaises(h5.server.VerificationError):
            h5.release("test-ack", IMAGE)

    def test_existing_service_preserves_cluster_ip(self):
        self.live = workload()
        self.network["service/huahuo-h5"] = {"spec": {"type": "ClusterIP", "selector": {}, "ports": [],
                                                        "clusterIP": "10.0.0.123", "clusterIPs": ["10.0.0.123"]}}
        with patch.object(h5.server, "patch_image"), patch.object(h5, "update") as update:
            h5.release("test-ack", IMAGE)
            update.assert_called_once_with("test-ack", self.live, IMAGE, "h5")
        self.assertFalse(any(args[0] == "create" and not any(arg.startswith("--dry-run=") for arg in args)
                             and "kind: Service" in kwargs.get("source", "") for args, kwargs in self.events))

    def test_existing_service_drift_prevents_writes(self):
        self.network["service/huahuo-h5"] = {"spec": {"type": "LoadBalancer", "selector": {}, "ports": []}}
        with self.assertRaises(h5.server.VerificationError):
            h5.release("test-ack", IMAGE)
        self.assertFalse(any(args[0] == "create" and not any(arg.startswith("--dry-run=") for arg in args)
                             for args, _ in self.events))

    def test_first_readiness_uses_get_until_the_exact_image_is_available(self):
        pending = workload()
        pending["status"]["availableReplicas"] = 0
        with patch.object(h5.server, "get_deployment", side_effect=[pending, workload()]) as read, patch.object(h5.time, "sleep"):
            h5.wait_initial("test-ack", IMAGE)
            self.assertEqual(read.call_count, 2)

    def test_first_readiness_rejects_a_changed_image(self):
        changed = workload()
        changed["spec"]["template"]["spec"]["containers"][0]["image"] = "another-image"
        with patch.object(h5.server, "get_deployment", return_value=changed):
            with self.assertRaises(h5.server.VerificationError):
                h5.wait_initial("test-ack", IMAGE)

    def test_preflight_failure_prevents_creation(self):
        with patch.object(h5.server, "read_workload", side_effect=h5.server.VerificationError("invalid digest")):
            with self.assertRaises(h5.server.VerificationError):
                h5.release("test-ack", IMAGE)
        self.assertEqual(self.events, [])


if __name__ == "__main__":
    unittest.main()
