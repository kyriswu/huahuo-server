import copy
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("verify_candidate", Path(__file__).with_name("verify-candidate.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

OLD = "registry.example/huahuo/server@sha256:" + "1" * 64
NEW = "registry.example/huahuo/server@sha256:" + "2" * 64
ROLES = ("worker", "scheduler", "api", "admin")


class VerifierJobDiagnosticsTest(unittest.TestCase):
    def test_reports_cpu_shortage_even_after_the_deadline_removes_the_pod(self):
        job = "job/huahuo-verify-worker-config-test"
        conditions = [{ "type": "PodScheduled", "status": "False", "reason": "Unschedulable",
                        "message": "0/2 nodes are available: 2 Insufficient cpu." }]
        job_statuses = iter([{}, {"conditions": [{"type": "Failed", "status": "True", "reason": "DeadlineExceeded"}]}])

        def kubectl(context, operation, *args, **kwargs):
            if args[:2] == ("get", job):
                return json.dumps({"status": next(job_statuses)})
            if args[:2] == ("get", "pods"):
                return json.dumps({"items": [{"status": {"conditions": conditions}}]})
            raise AssertionError(args)

        with (patch.object(release, "create_job", return_value=job),
              patch.object(release, "kubectl", kubectl),
              patch.object(release.time, "sleep")):
            with self.assertRaises(release.VerificationError) as failure:
                release.check("test-ack", "worker", "config", {})
        self.assertEqual(failure.exception.diagnostic, {
            "check": "worker/config", "reason": "INSUFFICIENT_CPU", "job": "huahuo-verify-worker-config-test",
        })


class FakeCluster:
    def __init__(self):
        self.events = []
        self.dry_run_failure = None
        self.dry_run_drift = None
        self.worker_exit_code = None
        self.worker_poll_count = 0
        self.live = {role: self.deployment(role) for role in ROLES}

    def deployment(self, role):
        labels = {"app.kubernetes.io/name": "huahuo-server", "app.kubernetes.io/component": role}
        pod = {"serviceAccountName": "sa-huahuo-server", "nodeSelector": {"kubernetes.io/arch": "arm64"}, "containers": [{
            "name": role,
            "image": OLD,
            "env": [{"name": "APP_ENV", "value": "test"},
                    {"name": "SERVICE_ROLE", "value": "api-server" if role == "api" else role}],
        }]}
        return {"kind": "Deployment", "metadata": {"name": f"huahuo-{role}", "uid": role,
                                                     "namespace": release.NAMESPACE, "generation": 1},
                "spec": {"replicas": 1, "selector": {"matchLabels": labels},
                         "template": {"spec": pod},
                         "strategy": {"type": "Recreate" if role == "scheduler" else "RollingUpdate"}},
                "status": {"observedGeneration": 1, "replicas": 1, "updatedReplicas": 1, "availableReplicas": 1}}

    def candidate(self, role):
        deployment = self.deployment(role)
        deployment["spec"]["template"]["spec"]["containers"][0]["image"] = NEW
        if role == "migrate":
            deployment["kind"] = "Job"
        return deployment

    def pod(self, role, current, deleting=False):
        suffix = "new" if current else "old"
        metadata = {"name": f"{role}-{suffix}", "uid": f"{role}-pod-{suffix}", "namespace": release.NAMESPACE,
                    "ownerReferences": [{"kind": "ReplicaSet", "uid": f"{role}-rs-{suffix}", "controller": True}]}
        if deleting:
            metadata["deletionTimestamp"] = "2026-11-22T06:00:00Z"
        state = {"running": {}}
        if deleting and self.worker_exit_code is not None:
            state = {"terminated": {"exitCode": self.worker_exit_code}}
        return {"kind": "Pod", "metadata": metadata,
                "spec": {"containers": [{"name": role, "image": NEW if current else OLD}]},
                "status": {"conditions": [{"type": "Ready", "status": "False" if deleting else "True"}],
                           "containerStatuses": [{"name": role, "state": state}]}}

    def replica_set(self, role, suffix):
        return {"kind": "ReplicaSet", "metadata": {"uid": f"{role}-rs-{suffix}",
                 "namespace": release.NAMESPACE,
                 "ownerReferences": [{"kind": "Deployment", "uid": role, "controller": True}]}}

    def kubectl(self, context, operation, *arguments, **kwargs):
        assert context == "test-ack"
        command, resource, *_ = arguments
        if command == "get" and resource == "service/huahuo-api":
            return json.dumps({"spec": {"type": "ClusterIP", "ports": [{"port": 3000, "targetPort": "http"}],
                "selector": self.live["api"]["spec"]["selector"]["matchLabels"]}})
        if command == "get" and resource == "serviceaccount/sa-huahuo-server":
            return resource
        if resource == "replicasets,pods":
            role = arguments[3].split("app.kubernetes.io/component=")[1].split(",")[0]
            current = self.live[role]["spec"]["template"]["spec"]["containers"][0]["image"] == NEW
            items = [self.replica_set(role, "new" if current else "old"), self.pod(role, current)]
            if current and role == "worker" and self.live[role]["metadata"]["generation"] == 2:
                self.worker_poll_count += 1
                if self.worker_poll_count == 1:
                    items += [self.replica_set(role, "old"), self.pod(role, False, deleting=True)]
                    self.events.append("old-worker-visible")
                else:
                    self.events.append("old-worker-gone")
            return json.dumps({"items": items})
        role = resource.removeprefix("deployment/huahuo-")
        if command == "get":
            return json.dumps(self.live[role])
        assert command == "patch"
        operations = json.loads(arguments[arguments.index("--patch") + 1])
        self.assert_patch(operations, role)
        if "--dry-run=server" in arguments:
            self.events.append(f"dry:{role}")
            if self.dry_run_failure == role:
                raise release.VerificationError("dry run rejected")
        else:
            self.events.append(f"patch:{role}")
        updated = copy.deepcopy(self.live[role])
        updated["metadata"]["generation"] = 2
        updated["status"]["observedGeneration"] = 2
        updated["spec"]["template"]["spec"]["containers"][0]["image"] = NEW
        if "--dry-run=server" not in arguments:
            self.live[role] = updated
        elif self.dry_run_drift == role:
            updated["spec"]["template"]["spec"]["serviceAccountName"] = "unexpected"
        return json.dumps(updated)

    def assert_patch(self, operations, role):
        assert operations[-1] == {"op": "replace", "path": "/spec/template/spec/containers/0/image", "value": NEW}
        assert {"op": "test", "path": "/metadata/uid", "value": role} in operations
        assert {"op": "test", "path": "/metadata/generation", "value": 1} in operations
        assert all(operation["op"] == "test" for operation in operations[:-1])


class ExistingRolloutTest(unittest.TestCase):
    def run_rollout(self, cluster, *, block_gate=False, concurrent_change=False):
        arguments = ["verify-candidate.py", "--context", "test-ack", "--image", NEW, "--rollout-existing",
                     "--expected-db-host", "db.test.invalid", "--expected-database", "huahuo-test", "--rollout-timeout", "30"]

        def check(context, role, stage, pod, *args, **kwargs):
            cluster.events.append(f"gate:{role}/{stage}")
            self.assertEqual(pod["containers"][0]["image"], NEW)
            if block_gate and stage == "db-preflight":
                raise release.VerificationError("database has pending migrations")
            if concurrent_change and (role, stage) == ("admin", "runtime"):
                cluster.live["scheduler"]["metadata"]["generation"] += 1

        with (patch.object(release.sys, "argv", arguments),
              patch.object(release, "kubectl", cluster.kubectl),
              patch.object(release, "read_workload", lambda context, role, image: cluster.candidate(role)),
              patch.object(release, "check", check),
              patch.object(release.time, "sleep")):
            return release.main()

    def test_waits_for_old_worker_even_when_deployment_status_already_looks_ready(self):
        cluster = FakeCluster()
        self.assertEqual(self.run_rollout(cluster), 0)
        self.assertEqual(cluster.events[:4], [f"dry:{role}" for role in ROLES])
        self.assertIn("gate:admin/runtime", cluster.events[:cluster.events.index("patch:worker")])
        self.assertEqual([event for event in cluster.events if event.startswith("patch:")],
                         [f"patch:{role}" for role in ROLES])
        self.assertLess(cluster.events.index("old-worker-visible"), cluster.events.index("old-worker-gone"))
        self.assertLess(cluster.events.index("old-worker-gone"), cluster.events.index("patch:scheduler"))

    def test_observed_forced_worker_exit_stops_scheduler_and_api_changes(self):
        cluster = FakeCluster()
        cluster.worker_exit_code = 124
        self.assertEqual(self.run_rollout(cluster), 1)
        self.assertEqual([event for event in cluster.events if event.startswith("patch:")], ["patch:worker"])

    def test_rejected_last_dry_run_or_migration_gate_never_patches_any_role(self):
        for blocked in ("dry-run", "admission-drift", "db-preflight", "changed-after-preflight"):
            with self.subTest(blocked=blocked):
                cluster = FakeCluster()
                if blocked == "dry-run":
                    cluster.dry_run_failure = "admin"
                if blocked == "admission-drift":
                    cluster.dry_run_drift = "admin"
                self.assertEqual(self.run_rollout(cluster, block_gate=blocked == "db-preflight",
                                                 concurrent_change=blocked == "changed-after-preflight"), 1)
                self.assertFalse(any(event.startswith("patch:") for event in cluster.events))

    def test_ready_deployments_at_requested_digest_are_not_restarted(self):
        cluster = FakeCluster()
        for deployment in cluster.live.values():
            deployment["spec"]["template"]["spec"]["containers"][0]["image"] = NEW
        self.assertEqual(self.run_rollout(cluster), 0)
        self.assertFalse(any(event.startswith("patch:") for event in cluster.events))

    def test_mismatched_live_architecture_stops_before_creating_jobs_or_patching(self):
        cluster = FakeCluster()
        cluster.live["api"]["spec"]["template"]["spec"]["nodeSelector"] = {"kubernetes.io/arch": "amd64"}
        self.assertEqual(self.run_rollout(cluster), 1)
        self.assertEqual(cluster.events, [])


class FakeAudioCluster:
    name = "huahuo-audio-extractor"
    repository = "huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server"
    image = repository + "@sha256:" + "2" * 64
    dormant_image = "example.invalid/huahuo-audio-extractor:bootstrap"
    selector = {"app.kubernetes.io/name": name}

    def __init__(self, *, dormant=False):
        self.events = []
        self.actions = []
        self.denied = False
        self.persistent_scratch = False
        self.tip_changed = False
        self.generation_changed = False
        self.drift_dry_run = False
        self.dep = {
            "kind": "Deployment",
            "metadata": {"uid": "extractor-uid", "name": self.name, "namespace": "ns-applications", "generation": 3},
            "spec": {
                "replicas": 0 if dormant else 1,
                "strategy": {"type": "RollingUpdate", "rollingUpdate": {"maxSurge": 1, "maxUnavailable": 0}},
                "selector": {"matchLabels": self.selector},
                "template": {
                    "metadata": {"labels": self.selector},
                    "spec": {
                        "serviceAccountName": "sa-huahuo-server", "automountServiceAccountToken": False,
                        "nodeSelector": {"alibabacloud.com/nodepool-id": "permanent-test", "kubernetes.io/arch": "arm64",
                                         "kubernetes.io/os": "linux"},
                        "containers": [{
                            "name": "extractor",
                            "image": self.dormant_image if dormant else self.repository + "@sha256:" + "1" * 64,
                            "readinessProbe": {"httpGet": {"path": "/readyz", "port": "http"}},
                            "ports": [{"name": "http", "containerPort": 8080}],
                            "env": [{"name": "CLIENTS_FILE", "value": "/run/extractor/clients.json"}],
                            "volumeMounts": [
                                {"name": "scratch", "mountPath": "/data"},
                                {"name": "clients", "mountPath": "/run/extractor", "readOnly": True},
                            ],
                        }],
                        "volumes": [
                            {"name": "scratch", "emptyDir": {"sizeLimit": "8Gi"}},
                            {"name": "clients", "secret": {"secretName": self.name + "-clients"}},
                        ],
                    },
                },
            },
        }
        self.observe()

    def observe(self):
        replicas = self.dep["spec"]["replicas"]
        self.dep["status"] = {"observedGeneration": self.dep["metadata"]["generation"], **dict.fromkeys(
            ("replicas", "updatedReplicas", "availableReplicas", "readyReplicas"), replicas)}

    def kubectl(self, context, operation, *args, **kwargs):
        assert context == "test-ack"
        self.actions.append(args)
        if args[:2] == ("auth", "can-i"):
            if self.denied and args[2] == "patch":
                raise release.VerificationError("permission denied")
            assert args[3] in {f"deployment/{self.name}", f"service/{self.name}", "replicasets.apps", "pods"}
            return "yes"
        if args[:2] == ("get", f"deployment/{self.name}"):
            current = copy.deepcopy(self.dep)
            if self.generation_changed and "write" in self.events:
                current["metadata"]["generation"] += 1
            if self.persistent_scratch:
                current["spec"]["template"]["spec"]["volumes"][0] = {
                    "name": "scratch", "persistentVolumeClaim": {"claimName": "unexpected"},
                }
            return json.dumps(current)
        if args[:2] == ("get", f"service/{self.name}"):
            return json.dumps({"spec": {"type": "ClusterIP", "selector": self.selector,
                                        "ports": [{"name": "http", "port": 8080, "targetPort": "http"}]}})
        if args[:2] == ("get", "replicasets,pods"):
            if self.dep["spec"]["replicas"] == 0:
                return json.dumps({"items": []})
            generation = self.dep["metadata"]["generation"]
            rs_uid = f"rs-{generation}"
            return json.dumps({"items": [
                {"kind": "ReplicaSet", "metadata": {"uid": rs_uid, "ownerReferences": [
                    {"kind": "Deployment", "uid": self.dep["metadata"]["uid"], "controller": True}]}},
                *[{"kind": "Pod", "metadata": {"uid": f"pod-{generation}-{i}", "namespace": "ns-applications",
                    "ownerReferences": [{"kind": "ReplicaSet", "uid": rs_uid, "controller": True}]},
                    "spec": self.dep["spec"]["template"]["spec"],
                    "status": {"conditions": [{"type": "Ready", "status": "True"}],
                               "containerStatuses": [{"name": "extractor", "state": {"running": {}}}]}}
                  for i in range(self.dep["spec"]["replicas"])],
            ]})
        assert args[:2] == ("patch", f"deployment/{self.name}"), args
        dry = "--dry-run=server" in args
        self.events.append("dry" if dry else "write")
        operations = json.loads(args[args.index("--patch") + 1])
        aliases = {"uid": self.dep["metadata"]["uid"], "generation": self.dep["metadata"]["generation"], "name": "extractor"}
        assert [item["value"] for item in operations if item["op"] == "test"] == list(aliases.values())
        updated = copy.deepcopy(self.dep)
        updated["metadata"]["generation"] += 1
        for item in (op for op in operations if op["op"] == "replace"):
            if item["path"] == "/spec/template/spec/containers/0/image":
                updated["spec"]["template"]["spec"]["containers"][0]["image"] = item["value"]
            else:
                assert item["path"] == "/spec/replicas" and self.dep["spec"]["replicas"] == 0 and item["value"] == 1
                updated["spec"]["replicas"] = item["value"]
        if dry and self.drift_dry_run:
            updated["spec"]["strategy"]["rollingUpdate"]["maxUnavailable"] = 1
        if not dry:
            self.dep = updated
            self.observe()
        return json.dumps(updated)

    def git(self, command, operation, **kwargs):
        assert command[:3] == ["git", "-C", "/trusted/checkout"]
        if command[3:] == ["remote", "get-url", "origin"]:
            return "git@github.com:kyriswu/huahuo-server.git\n"
        assert command[3:] == ["ls-remote", "--exit-code", "origin", "refs/heads/test"]
        self.events.append("tip")
        return ("b" if self.tip_changed else "a") * 40 + "\trefs/heads/test\n"


class AudioRolloutTest(unittest.TestCase):
    def run_candidate(self, cluster, *, preflight=False):
        with tempfile.TemporaryDirectory() as temporary:
            report = Path(temporary) / "failure.json"
            arguments = ["verify-candidate.py", "--context", "test-ack", "--workload", "audio-extractor",
                         "--failure-report", str(report)]
            if preflight:
                arguments += ["--preflight-only"]
            else:
                arguments += ["--rollout-existing", "--image", cluster.image, "--rollout-deadline", "4900",
                              "--source-checkout", "/trusted/checkout", "--expected-test-sha", "a" * 40]
            with (patch.object(release.sys, "argv", arguments),
                  patch.object(release, "kubectl", cluster.kubectl),
                  patch.object(release, "run", cluster.git),
                  patch.object(release.time, "time", return_value=1000),
                  patch.object(release.time, "sleep")):
                status = release.main()
            return status, json.loads(report.read_text()) if report.exists() else None

    def test_preflight_uses_named_permissions_and_resource_reads_only(self):
        cluster = FakeAudioCluster(dormant=True)
        self.assertEqual(self.run_candidate(cluster, preflight=True), (0, None))
        self.assertTrue(cluster.actions)
        self.assertFalse(cluster.events)

    def test_first_release_activates_dormant_workload_via_shared_patch(self):
        cluster = FakeAudioCluster(dormant=True)
        self.assertEqual(self.run_candidate(cluster), (0, None))
        self.assertEqual(cluster.events, ["dry", "tip", "write"])
        self.assertEqual(cluster.dep["spec"]["replicas"], 1)
        self.assertEqual(cluster.dep["spec"]["template"]["spec"]["containers"][0]["image"], cluster.image)

    def test_preserves_scaled_replicas_and_does_not_restart_a_matching_digest(self):
        cluster = FakeAudioCluster()
        cluster.dep["spec"]["replicas"] = 2
        cluster.observe()
        self.assertEqual(self.run_candidate(cluster), (0, None))
        self.assertEqual(cluster.events, ["dry", "tip", "write"])
        self.assertEqual(cluster.dep["spec"]["replicas"], 2)
        cluster.events.clear()
        self.assertEqual(self.run_candidate(cluster), (0, None))
        self.assertNotIn("write", cluster.events)

    def test_guards_before_first_write_and_returns_bounded_stages(self):
        for scenario, stage in (("denied", "authorization"), ("persistent_scratch", "preflight"),
                                ("tip_changed", "preflight"), ("drift_dry_run", "rollout")):
            with self.subTest(scenario=scenario):
                cluster = FakeAudioCluster(dormant=True)
                setattr(cluster, scenario, True)
                self.assertEqual(self.run_candidate(cluster), (1, {"stage": stage}))
                self.assertNotIn("write", cluster.events)

    def test_observation_rejects_concurrent_deployment_change(self):
        cluster = FakeAudioCluster()
        cluster.generation_changed = True
        self.assertEqual(self.run_candidate(cluster), (1, {"stage": "rollout"}))
        self.assertIn("write", cluster.events)

    def test_zero_replicas_allow_first_activation_only(self):
        cluster = FakeAudioCluster(dormant=True)
        cluster.dep["spec"]["template"]["spec"]["containers"][0]["image"] = cluster.image
        self.assertEqual(self.run_candidate(cluster), (1, {"stage": "preflight"}))
        self.assertFalse(cluster.events)


if __name__ == "__main__":
    unittest.main()
