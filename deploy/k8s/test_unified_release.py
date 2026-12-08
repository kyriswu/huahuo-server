import copy
import json
import unittest
from unittest.mock import patch

from test_verify_candidate import FakeCluster, NEW, OLD, ROLES, release


class UnifiedCluster(FakeCluster):
    def __init__(self, *, first_h5=False):
        super().__init__()
        if not first_h5:
            self.live["h5"] = self.deployment("h5")
        self.network = {}
        self.commands = []
        self.h5_poll_count = 0
        self.h5_progress_failure = False
        self.h5_created_image_drift = False
        self.h5_readiness_identity_drift = False
        self.h5_dry_run_admission_drift = None
        self.h5_created_admission_drift = None

    def deployment(self, role):
        deployment = super().deployment(role)
        if role == "h5":
            pod = deployment["spec"]["template"]["spec"]
            pod["automountServiceAccountToken"] = False
            container = pod["containers"][0]
            container["command"] = ["node", "--enable-source-maps", "dist/entrypoints/h5.js"]
            container["env"] += [
                {"name": "NODE_ENV", "value": "production"},
                {"name": "HOST", "value": "0.0.0.0"},
                {"name": "PORT", "value": "3000"},
                {"name": "H5_PUBLIC_BASE_URL", "value": "https://h5-test.hzkeyouxiang.cn"},
            ]
        return deployment

    def networking(self, kind):
        labels = {"app.kubernetes.io/name": "huahuo-server", "app.kubernetes.io/component": "h5"}
        if kind == "Service":
            spec = {"type": "ClusterIP", "selector": labels,
                    "ports": [{"name": "http", "port": 3000, "targetPort": "http", "protocol": "TCP"}]}
            name = "huahuo-h5"
        else:
            spec = {"podSelector": {"matchLabels": labels}, "policyTypes": ["Ingress"],
                    "ingress": [{"ports": [{"protocol": "TCP", "port": 3000}]}]}
            name = "huahuo-h5-http"
        return {"kind": kind, "metadata": {"name": name, "namespace": release.NAMESPACE}, "spec": spec}

    def kubectl(self, context, operation, *arguments, **kwargs):
        self.commands.append(arguments)
        command, resource, *_ = arguments
        if command == "get" and resource in ("service/huahuo-h5", "networkpolicy/huahuo-h5-http"):
            value = self.network.get(resource)
            return json.dumps(value) if value else ""
        if command == "get" and resource.startswith("deployment/huahuo-") and resource.removeprefix("deployment/huahuo-") not in self.live:
            return ""
        if command == "get" and resource == "service/huahuo-api" and "api" not in self.live:
            return json.dumps({"spec": {"type": "ClusterIP", "ports": [{"port": 3000, "targetPort": "http"}],
                "selector": self.deployment("api")["spec"]["selector"]["matchLabels"]}})
        if command == "get" and resource == "pods":
            return "" if "name" in arguments else json.dumps({"items": []})
        if command == "create":
            source = kwargs["source"]
            try:
                value = json.loads(source)
            except ValueError:
                value = self.networking("Service" if "kind: Service\n" in source else "NetworkPolicy")
            kind = value["kind"]
            resource_name = f"{kind.lower()}/{value['metadata']['name']}"
            dry = any(arg.startswith("--dry-run=") for arg in arguments)
            if kind == "Deployment" and value["metadata"]["name"] == "huahuo-h5":
                drift = self.h5_dry_run_admission_drift if dry else self.h5_created_admission_drift
                if drift == "envFrom":
                    value["spec"]["template"]["spec"]["containers"][0]["envFrom"] = [
                        {"secretRef": {"name": "backend"}},
                    ]
                elif drift == "command":
                    value["spec"]["template"]["spec"]["containers"][0]["command"] = ["node", "dist/entrypoints/admin.js"]
            if "--dry-run=client" not in arguments:
                self.events.append(f"{'drycreate' if dry else 'create'}:{resource_name}")
            if not dry:
                if kind == "Deployment":
                    value = copy.deepcopy(value)
                    role = value["metadata"]["name"].removeprefix("huahuo-")
                    value["metadata"].update(uid=role, generation=1)
                    value["status"] = {"observedGeneration": 1, "replicas": 1,
                                       "updatedReplicas": 1, "availableReplicas": 1}
                    if role == "h5" and self.h5_created_image_drift:
                        value["spec"]["template"]["spec"]["containers"][0]["image"] = OLD
                    self.live[role] = value
                else:
                    self.network[resource_name] = value
            return json.dumps(value)
        result = super().kubectl(context, operation, *arguments, **kwargs)
        if resource == "replicasets,pods" and "app.kubernetes.io/component=h5" in arguments[3]:
            current = self.live["h5"]["spec"]["template"]["spec"]["containers"][0]["image"] == NEW
            if current and self.live["h5"]["metadata"]["generation"] == 2:
                self.h5_poll_count += 1
                if self.h5_poll_count == 1:
                    parsed = json.loads(result)
                    parsed["items"] += [self.replica_set("h5", "old"), self.pod("h5", False, deleting=True)]
                    self.events.append("old-h5-visible")
                    result = json.dumps(parsed)
                else:
                    self.events.append("old-h5-gone")
        if resource == "deployment/huahuo-h5" and command == "get" and self.h5_progress_failure:
            parsed = json.loads(result)
            if parsed["metadata"]["generation"] == 2:
                parsed["status"]["conditions"] = [{"reason": "ProgressDeadlineExceeded"}]
                result = json.dumps(parsed)
        if resource == "deployment/huahuo-h5" and command == "get" and self.h5_readiness_identity_drift:
            parsed = json.loads(result)
            if parsed["spec"]["template"]["spec"]["containers"][0]["image"] == NEW:
                parsed["metadata"]["uid"] = "unexpected-controller"
                result = json.dumps(parsed)
        return result


class UnifiedReleaseTests(unittest.TestCase):
    def run_release(self, cluster, *, failed_check=None, bootstrap=False, deadline=None):
        arguments = ["verify-candidate.py", "--context", "test-ack", "--image", NEW, "--with-h5",
                     "--bootstrap-empty-db" if bootstrap else "--rollout-existing", "--expected-db-host", "db.test.invalid",
                     "--expected-database", "huahuo-test"]
        if not bootstrap:
            arguments += ["--rollout-timeout", "30"]
        if deadline is not None:
            arguments += ["--rollout-deadline", str(deadline)]
        checks = []

        def check(context, role, stage, pod, target=None, **kwargs):
            checks.append((role, stage))
            cluster.events.append(f"gate:{role}/{stage}")
            self.assertEqual(pod["containers"][0]["image"], NEW)
            if role == "h5":
                self.assertIsNone(target, "H5 must not receive the database target guard")
                self.assertNotIn("envFrom", pod["containers"][0])
                self.assertNotIn("volumes", pod)
                self.assertNotIn("DATABASE_URL", {item["name"] for item in pod["containers"][0]["env"]})
            if (role, stage) == failed_check:
                raise release.VerificationError("candidate check failed")

        with (patch.object(release.sys, "argv", arguments),
              patch.object(release, "kubectl", cluster.kubectl),
              patch.object(release, "read_workload", lambda context, role, image: cluster.candidate(role)),
              patch.object(release, "check", check),
              patch.object(release, "migrate_empty_database", lambda *args: cluster.events.append("migrate-empty-db")),
              patch.object(release.time, "sleep")):
            result = release.main()
        return result, checks

    def test_h5_uses_common_config_and_rollout_without_database_stages(self):
        cluster = UnifiedCluster()
        result, checks = self.run_release(cluster)
        self.assertEqual(result, 0)
        self.assertEqual([stage for role, stage in checks if role == "h5"], ["config"])
        self.assertEqual({role for role, stage in checks if stage == "config"}, {*ROLES, "h5", "migrate"})
        self.assertEqual([event for event in cluster.events if event.startswith("patch:")],
                         [f"patch:{role}" for role in (*ROLES, "h5")])
        self.assertLess(cluster.events.index("gate:h5/config"), cluster.events.index("patch:worker"))
        self.assertLess(cluster.events.index("old-h5-visible"), cluster.events.index("old-h5-gone"))

    def test_h5_config_failure_prevents_any_real_cluster_write(self):
        cluster = UnifiedCluster(first_h5=True)
        result, _ = self.run_release(cluster, failed_check=("h5", "config"))
        self.assertEqual(result, 1)
        self.assertFalse(any(event.startswith(("patch:", "create:")) for event in cluster.events))

    def test_first_h5_joins_common_rollout_with_only_existing_read_permissions(self):
        cluster = UnifiedCluster(first_h5=True)
        result, _ = self.run_release(cluster)
        self.assertEqual(result, 0)
        self.assertEqual({event for event in cluster.events if event.startswith("create:")}, {
            "create:service/huahuo-h5", "create:networkpolicy/huahuo-h5-http", "create:deployment/huahuo-h5",
        })
        self.assertEqual(cluster.live["h5"]["spec"]["template"]["spec"]["containers"][0]["image"], NEW)
        self.assertFalse(any(command[0] in ("list", "watch", "rollout") or "--watch" in command
                             for command in cluster.commands))
        self.assertFalse(any(command[:2] == ("get", "deployments") for command in cluster.commands))

    def test_h5_backend_secret_injection_stops_all_role_updates(self):
        cluster = UnifiedCluster()
        cluster.live["h5"]["spec"]["template"]["spec"]["containers"][0]["envFrom"] = [
            {"secretRef": {"name": "huahuo-admin-env"}},
        ]
        result, _ = self.run_release(cluster)
        self.assertEqual(result, 1)
        self.assertFalse(any(event.startswith(("patch:", "create:")) for event in cluster.events))

    def test_h5_environment_and_identity_drift_stops_before_config_jobs_or_writes(self):
        for drift in ("environment", "extra-secret-variable", "command", "volumes", "init-container",
                      "token-mount", "architecture", "unready"):
            with self.subTest(drift=drift):
                cluster = UnifiedCluster()
                deployment = cluster.live["h5"]
                pod = deployment["spec"]["template"]["spec"]
                container = pod["containers"][0]
                if drift == "environment":
                    next(item for item in container["env"] if item["name"] == "H5_PUBLIC_BASE_URL")["value"] = "https://unexpected.invalid"
                elif drift == "extra-secret-variable":
                    container["env"].append({"name": "DATABASE_URL", "valueFrom": {"secretKeyRef": {"name": "backend", "key": "DATABASE_URL"}}})
                elif drift == "command":
                    container["command"] = ["node", "dist/entrypoints/admin.js"]
                elif drift == "volumes":
                    pod["volumes"] = [{"name": "backend", "secret": {"secretName": "backend"}}]
                elif drift == "init-container":
                    pod["initContainers"] = [{"name": "unexpected", "image": OLD}]
                elif drift == "token-mount":
                    pod["automountServiceAccountToken"] = True
                elif drift == "architecture":
                    pod["nodeSelector"]["kubernetes.io/arch"] = "amd64"
                elif drift == "unready":
                    deployment["status"]["availableReplicas"] = 0
                result, checks = self.run_release(cluster)
                self.assertEqual(result, 1)
                self.assertEqual(checks, [])
                self.assertFalse(any(event.startswith(("patch:", "create:")) for event in cluster.events))

    def test_rejected_h5_dry_run_stops_before_config_jobs_or_writes(self):
        cluster = UnifiedCluster()
        cluster.dry_run_failure = "h5"
        result, checks = self.run_release(cluster)
        self.assertEqual(result, 1)
        self.assertEqual(checks, [])
        self.assertFalse(any(event.startswith(("patch:", "create:")) for event in cluster.events))

    def test_h5_network_drift_stops_all_role_updates(self):
        for resource in ("service/huahuo-h5", "networkpolicy/huahuo-h5-http"):
            with self.subTest(resource=resource):
                cluster = UnifiedCluster()
                kind = "Service" if resource.startswith("service/") else "NetworkPolicy"
                cluster.network[resource] = cluster.networking(kind)
                if kind == "Service":
                    cluster.network[resource]["spec"]["type"] = "LoadBalancer"
                else:
                    cluster.network[resource]["spec"]["ingress"] = [{}]
                result, _ = self.run_release(cluster)
                self.assertEqual(result, 1)
                self.assertFalse(any(event.startswith(("patch:", "create:")) for event in cluster.events))

    def test_h5_progress_failure_fails_the_same_release(self):
        cluster = UnifiedCluster()
        cluster.h5_progress_failure = True
        result, _ = self.run_release(cluster)
        self.assertEqual(result, 1)
        self.assertIn("patch:h5", cluster.events)

    def test_first_h5_does_not_accept_admission_image_drift(self):
        cluster = UnifiedCluster(first_h5=True)
        cluster.h5_created_image_drift = True
        result, _ = self.run_release(cluster)
        self.assertEqual(result, 1)
        self.assertIn("create:deployment/huahuo-h5", cluster.events)

    def test_first_h5_readiness_checks_controller_identity(self):
        cluster = UnifiedCluster(first_h5=True)
        cluster.h5_readiness_identity_drift = True
        result, _ = self.run_release(cluster)
        self.assertEqual(result, 1)
        self.assertIn("create:deployment/huahuo-h5", cluster.events)

    def test_first_h5_server_dry_run_rejects_admission_secret_or_command_injection(self):
        for drift in ("envFrom", "command"):
            with self.subTest(drift=drift):
                cluster = UnifiedCluster(first_h5=True)
                cluster.h5_dry_run_admission_drift = drift
                result, checks = self.run_release(cluster)
                self.assertEqual(result, 1)
                self.assertEqual(checks, [])
                self.assertFalse(any(event.startswith(("patch:", "create:")) for event in cluster.events))

    def test_first_h5_creation_rejects_admission_secret_or_command_injection(self):
        for drift in ("envFrom", "command"):
            with self.subTest(drift=drift):
                cluster = UnifiedCluster(first_h5=True)
                cluster.h5_created_admission_drift = drift
                result, _ = self.run_release(cluster)
                self.assertEqual(result, 1)
                self.assertIn("create:deployment/huahuo-h5", cluster.events)

    def test_bootstrap_uses_same_creation_and_waiting_for_all_five_roles(self):
        cluster = UnifiedCluster(first_h5=True)
        cluster.live = {}
        with patch.object(release.time, "time", return_value=1000):
            result, _ = self.run_release(cluster, bootstrap=True, deadline=20000)
        self.assertEqual(result, 0)
        self.assertIn("migrate-empty-db", cluster.events)
        self.assertEqual(set(cluster.live), {*ROLES, "h5"})
        self.assertTrue(all(deployment["spec"]["template"]["spec"]["containers"][0]["image"] == NEW
                            for deployment in cluster.live.values()))
        self.assertFalse(any(command[0] in ("list", "watch", "rollout") for command in cluster.commands))

    def test_bootstrap_rejects_insufficient_global_budget_before_database_write(self):
        cluster = UnifiedCluster(first_h5=True)
        cluster.live = {}
        rollout_seconds = release.ROLLOUT_SECONDS * (len(ROLES) + 1)
        post_migration_checks = 1 + len(release.ROLES) + len(release.RUNTIME_ROLES)
        command_overhead = 2 * release.COMMAND_TIMEOUT_SECONDS
        required_after_preflight = (915 + command_overhead
                                    + post_migration_checks * (release.JOB_WAIT_SECONDS + command_overhead)
                                    + rollout_seconds + 60)
        with patch.object(release.time, "time", return_value=1000):
            result, _ = self.run_release(cluster, bootstrap=True,
                                         deadline=1000 + required_after_preflight - 1)
        self.assertEqual(result, 1)
        self.assertNotIn("migrate-empty-db", cluster.events)
        self.assertFalse(any(event.startswith(("patch:", "create:")) for event in cluster.events))

    def test_bootstrap_reserves_job_submission_and_log_reads_before_database_write(self):
        cluster = UnifiedCluster(first_h5=True)
        cluster.live = {}
        # The old 3375-second estimate omitted 330 seconds of bounded kubectl calls.
        with patch.object(release.time, "time", return_value=1000):
            result, _ = self.run_release(cluster, bootstrap=True, deadline=1000 + 3375)
        self.assertEqual(result, 1)
        self.assertNotIn("migrate-empty-db", cluster.events)
        self.assertFalse(any(event.startswith(("patch:", "create:")) for event in cluster.events))

    def test_all_roles_at_requested_digest_are_not_restarted(self):
        cluster = UnifiedCluster()
        for deployment in cluster.live.values():
            deployment["spec"]["template"]["spec"]["containers"][0]["image"] = NEW
        result, _ = self.run_release(cluster)
        self.assertEqual(result, 0)
        self.assertFalse(any(event.startswith("patch:") for event in cluster.events))

    def test_existing_h5_service_keeps_its_allocated_cluster_ip(self):
        cluster = UnifiedCluster()
        service = cluster.networking("Service")
        service["spec"].update(clusterIP="10.0.0.123", clusterIPs=["10.0.0.123"])
        cluster.network["service/huahuo-h5"] = service
        result, _ = self.run_release(cluster)
        self.assertEqual(result, 0)
        self.assertEqual(cluster.network["service/huahuo-h5"]["spec"]["clusterIP"], "10.0.0.123")
        self.assertNotIn("create:service/huahuo-h5", cluster.events)


if __name__ == "__main__":
    unittest.main()
