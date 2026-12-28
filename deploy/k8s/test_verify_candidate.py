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
    def test_workload_manifests_pin_the_release_architecture(self):
        manifests = Path(__file__).with_name("manifests")
        for role in ROLES:
            with self.subTest(role=role):
                manifest = (manifests / f"{role}.yaml").read_text(encoding="utf-8")
                self.assertRegex(manifest, r"(?m)^ {6}nodeSelector:\n {8}kubernetes\.io/arch: arm64$")

    def test_production_manifests_use_the_production_environment_and_h5_origin(self):
        for role in (*ROLES, "h5", "web", "migrate"):
            with self.subTest(role=role):
                manifest = release.run([release.sys.executable, str(Path(__file__).with_name("render.py")),
                                        role, "--image", NEW, "--environment", "production"], "render")
                self.assertIn("value: production", manifest)
                self.assertNotIn("hzkeyouxiang.cn", manifest.replace("https://auth.hzkeyouxiang.cn", ""))
                if role in ROLES:
                    self.assertIn('name: REDIS_KEY_PREFIX\n              value: "huahuo-online"', manifest)
                if role in ("api", "worker"):
                    self.assertNotIn("vectordb.zilliz.com.cn", manifest)
                    for key in ("MILVUS_ADDRESS", "ZILLIZ_ENDPOINT"):
                        self.assertEqual(manifest.count(f"name: {key}"), 1)
                        self.assertIn(f"name: huahuo-api-env\n                  key: {key}", manifest)
                    self.assertIn('value: "http://huahuo-agent:4111"', manifest)
                    self.assertIn('value: "http://huahuo-voiceprint.ns-applications.svc.cluster.local:8000"', manifest)
                    for key in ("MILVUS_DATABASE", "VOICEPRINT_MILVUS_DATABASE"):
                        self.assertIn(f'name: {key}\n              value: "huahuo_online"', manifest)
                if role == "admin":
                    for key in ("HUAHUO_AUTH_URL", "HUAHUO_AUTH_PUBLIC_ORIGIN"):
                        self.assertIn(f'name: {key}\n              value: "https://auth.hzkeyouxiang.cn"', manifest)
                if role == "h5":
                    self.assertIn("https://h5.huahuoai.net", manifest)
                if role == "migrate":
                    self.assertIn("config.appEnv !== 'production'", manifest)

    def test_test_workloads_keep_their_own_service_settings(self):
        for role in ROLES:
            manifest = release.run([release.sys.executable, str(Path(__file__).with_name("render.py")),
                                    role, "--image", NEW, "--environment", "test"], "render")
            self.assertIn("value: test", manifest)
            self.assertNotIn("huahuo_online", manifest)
            self.assertNotIn("huahuo-online", manifest)
            self.assertNotIn("-privatelink.", manifest)
            self.assertNotIn("https://auth.hzkeyouxiang.cn", manifest)

    def test_reports_the_worker_outline_collection_check(self):
        source = {"status": "passed", "stage": "config", "role": "worker",
                  "automaticReleaseReady": True, "result": {"checkCount": 1, "assetOutlines": "accessible"}}
        self.assertEqual(release.verify_result(source, True, "worker", "config"),
                         "declared_checks=1, asset_outlines=accessible")

    def test_preserves_worker_outline_collection_failure_reason(self):
        for reason in ("ASSET_OUTLINES_MISSING", "ASSET_OUTLINES_UNAVAILABLE"):
            with self.subTest(reason=reason):
                source = {"status": "failed", "code": "RELEASE_" + reason}
                with self.assertRaises(release.VerificationError) as failure:
                    release.verify_result(source, False, "worker", "config")
                self.assertEqual(failure.exception.reason, reason)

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
    def test_resumes_the_paused_queue_cutover_against_the_ledger(self):
        cluster = FakeCluster()
        versions = [52]
        for deployment in cluster.live.values():
            deployment["spec"]["replicas"] = 0
        workloads = {role: {"spec": {"replicas": 1}} for role in release.RELEASE_ORDER}
        workloads["migrate"] = {}
        pods = {role: {} for role in release.ROLES}
        pods["worker"] = {"containers": [{}]}
        for current, pending in ((51, versions), (52, [])):
            with self.subTest(current=current):
                history = {"current": current, "target": 52, "pending": pending, "drainTimeoutMs": 600000}
                progress = {}
                with (patch.object(release, "patch_maintenance"), patch.object(release, "recheck_deployments"),
                      patch.object(release, "pause_roles") as pause, patch.object(release, "start_roles") as start,
                      patch.object(release, "check", return_value=history) as check,
                      patch.object(release, "migrate_existing_database") as migrate):
                    release.release_maintenance("test", cluster.live, workloads, pods, None, history, NEW,
                        release.time.time() + 4000, progress, versions, resume_queue=True)
                pause.assert_called_once()
                start.assert_called_once()
                self.assertEqual(migrate.call_count, int(bool(pending)))
                self.assertEqual([item.args[2] for item in check.call_args_list].count("db-verify"), len(release.ROLES))
                self.assertTrue(all(deployment["spec"]["replicas"] == 1 for deployment in start.call_args.args[2].values()))
                self.assertTrue(all(deployment["spec"]["replicas"] == 0 for deployment in cluster.live.values()))
                self.assertEqual(progress["deployments"], "complete")

    def test_reports_a_scoped_redis_reset_error_without_logging_the_redis_connection(self):
        workload = {"spec": {"template": {"spec": {"containers": [{"command": ["node"], "envFrom": []}]}}}}
        result = {"service": "migrate", "code": "TEST_QUEUE_RESET_FAILED", "failedVersion": 52, "applied": []}
        progress = {}
        with (patch.object(release, "target_command", return_value=["guard"]),
              patch.object(release, "submit_job", return_value="job/huahuo-migrate-fixture"),
              patch.object(release, "wait_for_job", return_value=False),
              patch.object(release, "kubectl", return_value=json.dumps(result))):
            with self.assertRaises(release.VerificationError) as error:
                release.migrate_existing_database("test", workload, {},
                    {"target": 52, "pending": [52]}, progress, maintenance=True)
        self.assertEqual(error.exception.diagnostic["reason"], "TEST_QUEUE_RESET_FAILED")
        self.assertEqual(progress, {"database": "started", "failedVersion": 52})

    def test_queue_reset_does_not_restart_old_roles_after_a_pg_rollback(self):
        cluster = FakeCluster()
        versions = [52]
        history = {"current": 51, "target": 52, "pending": versions, "drainTimeoutMs": 600000}
        progress = {"database": "not-started", "deployments": "not-started"}

        def stop_at_migration(*_args, **_options):
            progress["database"] = "not-written"
            raise release.VerificationError("Redis cleanup may have committed")

        with (patch.object(release, "patch_maintenance"), patch.object(release, "recheck_deployments"),
              patch.object(release, "pause_roles") as pause, patch.object(release, "start_roles") as start,
              patch.object(release, "check", return_value=history) as check,
              patch.object(release, "migrate_existing_database", side_effect=stop_at_migration)):
            with self.assertRaises(release.VerificationError):
                release.release_maintenance("test", cluster.live, {"migrate": {}},
                    {"migrate": {}, "worker": {"containers": [{}]}}, None,
                    history, NEW, release.time.time() + 4000, progress, versions)
            pause.assert_called_once()
            start.assert_not_called()
            self.assertEqual(check.call_args.args[2], "db-preflight")
            self.assertEqual(progress["deployments"], "paused")

    def test_only_exact_queue_maintenance_gives_the_migration_job_redis(self):
        migrate_env = {"secretRef": {"name": "huahuo-migrate"}}
        workload = {"spec": {"template": {"spec": {"containers": [
            {"command": ["node", "dist/entrypoints/migrate.js"], "envFrom": [migrate_env]}]}}}}
        prefix = {"name": "REDIS_KEY_PREFIX", "value": "configured-queue-prefix"}
        worker = {"env": [prefix, {"name": "OTHER_WORKER_SETTING", "value": "fixture"}],
                  "envFrom": [{"secretRef": {"name": "huahuo-worker-env"}}]}
        for pending, maintenance in (([52], True), ([52], False), ([46, 47], True)):
            with self.subTest(pending=pending, maintenance=maintenance):
                result = {"service": "migrate", "status": "complete", "current": pending[-1], "applied": pending}
                with (patch.object(release, "target_command", return_value=["guard"]),
                      patch.object(release, "submit_job", return_value="job/fixture") as submit,
                      patch.object(release, "wait_for_job", return_value=True),
                      patch.object(release, "kubectl", return_value=json.dumps(result))):
                    release.migrate_existing_database("test", workload, {},
                        {"target": pending[-1], "pending": pending}, {}, maintenance=maintenance, queue_worker=worker)
                container = submit.call_args.args[1]["spec"]["template"]["spec"]["containers"][0]
                shared = [{"configMapRef": {"name": "huahuo-config"}}, {"secretRef": {"name": "huahuo-redis"}}]
                self.assertEqual(container["envFrom"], [*shared, migrate_env] if pending == [52] and maintenance else [migrate_env])
                if pending == [52] and maintenance:
                    self.assertEqual(container["env"], [prefix, {"name": "REDIS_QUEUE_URL", "valueFrom": {"secretKeyRef": {
                        "name": "huahuo-worker-env", "key": "REDIS_QUEUE_URL", "optional": True}}}])
                else:
                    self.assertNotIn("env", container)

    def test_maintenance_only_restores_old_roles_after_verifying_the_unchanged_baseline(self):
        cluster = FakeCluster()
        versions = [46, 47]
        history = {"current": 45, "target": 47, "pending": versions, "drainTimeoutMs": 600000}
        for database, expected in (("not-written", "restored"), ("partial", "paused"), ("started", "paused")):
            with self.subTest(database=database):
                progress = {"database": "not-started", "deployments": "not-started"}
                def stop_at_migration(*_args, **_options):
                    self.assertEqual(progress["deployments"], "paused")
                    progress["database"] = database
                    if database == "partial":
                        progress["lastApplied"] = versions[0]
                    raise release.VerificationError("simulated migration stop")
                with (patch.object(release, "patch_maintenance") as patch_deployment,
                      patch.object(release, "recheck_deployments"),
                      patch.object(release, "pause_roles") as pause,
                      patch.object(release, "start_roles") as start,
                      patch.object(release, "check", return_value=history) as check,
                      patch.object(release, "migrate_existing_database", side_effect=stop_at_migration)):
                    with self.assertRaises(release.VerificationError):
                        release.release_maintenance("test", cluster.live, {"migrate": {}}, {"migrate": {}}, None,
                            history, NEW, release.time.time() + 4000, progress, versions)
                    self.assertEqual(patch_deployment.call_count, 8)
                    pause.assert_called_once()
                    if database == "not-written":
                        self.assertEqual(check.call_args.args[2], "maintenance-baseline")
                        start.assert_called_once()
                        self.assertEqual(len(start.call_args.args), 4)
                    else:
                        start.assert_not_called()
                    self.assertEqual(progress["deployments"], expected)

    def run_rollout(self, cluster, *, services=None, block_gate=False, concurrent_change=False,
                    automatic=False, migration_fails=False, remaining=450, check_external=False, external_fails=False, report=None):
        arguments = ["verify-candidate.py", "--context", "test-ack", "--image", NEW, "--rollout-existing",
                     "--expected-db-host", "db.test.invalid", "--expected-database", "huahuo-test", "--rollout-timeout", "30"]
        if services is not None:
            arguments += ["--services", *services]
        if report is not None:
            arguments += ["--failure-report", str(report)]
        if check_external:
            arguments += ["--check-external"]
        if automatic:
            arguments += ["--automatic-migrations", "[28,29,30]", "--rollout-deadline",
                          str(int(release.time.time()) + remaining)]

        def check(context, role, stage, pod, *args, **kwargs):
            cluster.events.append(f"gate:{role}/{stage}")
            self.assertEqual(pod["containers"][0]["image"], NEW)
            if external_fails and stage == "external":
                raise release.VerificationError("external dependency unavailable")
            if block_gate and stage == "db-preflight":
                raise release.VerificationError("database has pending migrations")
            if concurrent_change and (role, stage) == ("admin", "runtime"):
                cluster.live["scheduler"]["metadata"]["generation"] += 1
            if stage == "db-preflight" and kwargs.get("allowed_migrations"):
                self.assertEqual(kwargs["allowed_migrations"], [28, 29, 30])
                return {"current": 28, "target": 30, "pending": [29, 30]}

        def migrate(context, workload, target, history, progress):
            cluster.events.append("migration:29,30")
            self.assertEqual(history["pending"], [29, 30])
            if migration_fails:
                raise release.VerificationError("migration failed")

        with (patch.object(release.sys, "argv", arguments),
              patch.object(release, "kubectl", cluster.kubectl),
              patch.object(release, "read_workload", lambda context, role, image: cluster.candidate(role)),
              patch.object(release, "check", check),
              patch.object(release, "migrate_existing_database", migrate),
              patch.object(release.time, "sleep")):
            return release.main()

    def test_compatible_increment_runs_after_preflight_and_before_rollout(self):
        cluster = FakeCluster()
        self.assertEqual(self.run_rollout(cluster, automatic=True), 0)
        self.assertLess(cluster.events.index("gate:api/external"), cluster.events.index("migration:29,30"))
        self.assertLess(cluster.events.index("migration:29,30"), cluster.events.index("gate:api/db-verify"))
        self.assertLess(cluster.events.index("gate:admin/runtime"), cluster.events.index("patch:worker"))

    def test_budget_and_migration_failure_stop_before_any_rollout(self):
        for remaining, migration_fails in ((30, False), (450, True)):
            with self.subTest(remaining=remaining, migration_fails=migration_fails):
                cluster = FakeCluster()
                self.assertEqual(self.run_rollout(cluster, automatic=True, remaining=remaining, migration_fails=migration_fails), 1)
                self.assertEqual("migration:29,30" in cluster.events, migration_fails)
                self.assertFalse(any(event.startswith("patch:") for event in cluster.events))

    def test_pending_migrations_must_be_the_exact_suffix_of_the_reviewed_list(self):
        history = {"current": 28, "target": 30, "pending": [29, 30]}
        source = {"status": "passed", "stage": "db-preflight", "role": "migrate",
                  "automaticReleaseReady": True, "result": history}
        with self.assertRaises(release.VerificationError):
            release.verify_result(source, True, "migrate", "db-preflight")
        self.assertEqual(release.verify_result(source, True, "migrate", "db-preflight",
                                              allowed_migrations=[28, 29, 30]), "schema=28, pending=2")
        history["pending"] = [30]
        with self.assertRaises(release.VerificationError):
            release.verify_result(source, True, "migrate", "db-preflight", allowed_migrations=[28, 29, 30])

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

    def test_h5_only_release_leaves_all_runtime_deployments_unchanged(self):
        cluster = FakeCluster()
        before = copy.deepcopy(cluster.live)

        self.assertEqual(self.run_rollout(cluster, services=("h5",)), 0)

        self.assertEqual(cluster.live, before)
        self.assertFalse(any(event.startswith(("dry:", "patch:")) for event in cluster.events))

    def test_external_checks_run_before_worker_only_rollout(self):
        for external_fails in (False, True):
            with self.subTest(external_fails=external_fails):
                cluster = FakeCluster()
                before = copy.deepcopy(cluster.live)
                result = self.run_rollout(cluster, services=("worker",), check_external=True,
                                          external_fails=external_fails)
                self.assertIn("gate:api/external", cluster.events)
                self.assertEqual(cluster.live["api"], before["api"])
                if external_fails:
                    self.assertEqual(result, 1)
                    self.assertEqual(cluster.live, before)
                else:
                    self.assertEqual(result, 0)
                    self.assertLess(cluster.events.index("gate:api/external"), cluster.events.index("patch:worker"))

    def test_completed_rollout_reports_the_actual_verification_phases(self):
        with tempfile.TemporaryDirectory() as directory:
            report = Path(directory) / "report.json"
            self.assertEqual(self.run_rollout(FakeCluster(), services=("admin",), report=report), 0)
            timings = json.loads(report.read_text())["timings"]
            self.assertEqual(set(timings), {"preflight", "migration", "verification", "rollout"})
            self.assertTrue(all(type(value) is int and value >= 0 for value in timings.values()))

    def test_admin_only_release_preserves_every_unselected_deployment(self):
        cluster = FakeCluster()
        before = copy.deepcopy(cluster.live)

        self.assertEqual(self.run_rollout(cluster, services=("admin",)), 0)

        self.assertEqual(cluster.live["admin"]["spec"]["template"]["spec"]["containers"][0]["image"], NEW)
        self.assertEqual(cluster.live["admin"]["metadata"]["generation"], 2)
        for role in ("worker", "scheduler", "api"):
            with self.subTest(unselected_role=role):
                self.assertEqual(cluster.live[role], before[role])
        self.assertEqual([event for event in cluster.events if event.startswith("gate:")], [
            "gate:admin/config", "gate:migrate/config", "gate:migrate/db-preflight",
            "gate:admin/db-verify", "gate:migrate/db-verify", "gate:admin/runtime",
        ])
        self.assertEqual([event for event in cluster.events if event.startswith("patch:")], ["patch:admin"])

    def test_selected_services_follow_release_order_and_wait_for_worker_handoff(self):
        cluster = FakeCluster()
        before = copy.deepcopy(cluster.live)

        self.assertEqual(self.run_rollout(cluster, services=("api-server", "scheduler", "worker")), 0)

        self.assertEqual([event for event in cluster.events if event.startswith("patch:")],
                         ["patch:worker", "patch:scheduler", "patch:api"])
        self.assertLess(cluster.events.index("old-worker-visible"), cluster.events.index("old-worker-gone"))
        self.assertLess(cluster.events.index("old-worker-gone"), cluster.events.index("patch:scheduler"))
        for role in ("worker", "scheduler", "api"):
            with self.subTest(selected_role=role):
                self.assertEqual(cluster.live[role]["spec"]["template"]["spec"]["containers"][0]["image"], NEW)
        self.assertEqual(cluster.live["admin"], before["admin"])

    def test_selected_release_still_stops_for_database_gate_or_unselected_runtime_drift(self):
        for blocked in ("db-preflight", "unselected-runtime-drift"):
            with self.subTest(blocked=blocked):
                cluster = FakeCluster()
                before = copy.deepcopy(cluster.live)

                self.assertEqual(self.run_rollout(cluster, services=("admin",),
                                                 block_gate=blocked == "db-preflight",
                                                 concurrent_change=blocked == "unselected-runtime-drift"), 1)

                self.assertFalse(any(event.startswith("patch:") for event in cluster.events))
                self.assertEqual(cluster.live["admin"], before["admin"])
                if blocked == "unselected-runtime-drift":
                    self.assertEqual(cluster.live["scheduler"]["metadata"]["generation"], 2)
                else:
                    self.assertEqual(cluster.live, before)

    def test_invalid_service_selections_reject_before_any_deployment_patch(self):
        for services in (("admin", "admin"), ("unknown",), (), ("",)):
            with self.subTest(services=services):
                cluster = FakeCluster()
                before = copy.deepcopy(cluster.live)
                try:
                    result = self.run_rollout(cluster, services=services)
                except SystemExit as failure:
                    result = failure.code

                self.assertNotEqual(result, 0)
                self.assertEqual(cluster.live, before)
                self.assertFalse(any(event.startswith("patch:") for event in cluster.events))

    def test_first_release_waits_using_named_reads_without_deployment_list_or_watch(self):
        cluster = FakeCluster()
        manifests = {role: cluster.candidate(role) for role in ROLES}

        def kube(context, operation, *args, **kw):
            if args[0] == "create":
                manifest = json.loads(kw["source"])
                cluster.live[manifest["metadata"]["name"].removeprefix("huahuo-")] = manifest
                return json.dumps(manifest)
            self.assertEqual(args[0], "get")
            self.assertNotEqual(args[1], "deployments")
            return cluster.kubectl(context, operation, *args, **kw)

        with patch.object(release, "kubectl", side_effect=kube):
            release.deploy_first("test-ack", manifests)
        self.assertTrue(all(release.deployment_ready(item) for item in cluster.live.values()))

    def test_first_release_resumes_only_the_pinned_ready_worker(self):
        cluster = FakeCluster()
        manifests = {role: cluster.candidate(role) for role in ROLES}
        digest = OLD.split("@")[1]
        worker = cluster.live["worker"]
        pod = cluster.pod("worker", False)

        def kube(context, operation, *args, **kw):
            if args[:2] == ("get", "pods"):
                return json.dumps({"items": [pod]})
            if args[:2] in (("get", "deployment/huahuo-api"), ("get", "deployment/huahuo-scheduler"),
                             ("get", "deployment/huahuo-admin")):
                return ""
            return cluster.kubectl(context, operation, *args, **kw)

        with patch.object(release, "kubectl", side_effect=kube):
            with self.assertRaises(release.VerificationError):
                release.check_initial_cluster("test-ack", manifests)
            with self.assertRaises(release.VerificationError):
                release.check_initial_cluster("test-ack", manifests, worker_digest=NEW.split("@")[1])
            self.assertEqual(cluster.events, [])
            self.assertEqual(release.check_initial_cluster("test-ack", manifests, worker_digest=digest), worker)
            self.assertEqual(cluster.events, ["dry:worker"])
            pod["metadata"]["uid"] = "unexpected"
            with self.assertRaises(release.VerificationError):
                release.check_initial_cluster("test-ack", manifests, worker_digest=digest)

    def test_prepared_first_release_requires_complete_history_and_never_migrates(self):
        arguments = ["verify-candidate.py", "--context", "production", "--image", NEW,
                     "--bootstrap-prepared-db", "--expected-db-host", "db.example", "--expected-database", "prod"]
        workload = {"spec": {"template": {"spec": {}}}}
        with (patch.object(release.sys, "argv", arguments),
              patch.object(release, "ENVIRONMENT", "production"),
              patch.object(release, "read_workload", return_value=workload),
              patch.object(release, "check_initial_cluster") as initial,
              patch.object(release, "check") as check,
              patch.object(release, "migrate_empty_database") as migrate,
              patch.object(release, "deploy_first") as deploy):
            check.side_effect = lambda context, role, stage, *a, **kw: (
                release.verify_result({"status": "passed", "stage": stage, "role": "migrate",
                    "automaticReleaseReady": True, "result": {"pending": [2], "current": 1, "target": 2}},
                    True, role, stage) if stage == "db-preflight" else None)
            self.assertEqual(release.main(), 1)
            deploy.assert_not_called()
            check.side_effect = None
            check.reset_mock()
            self.assertEqual(release.main(), 0)
            initial.assert_called()
            migrate.assert_not_called()
            deploy.assert_called_once()
            stages = [call.args[2] for call in check.call_args_list]
            self.assertEqual(stages.count("db-verify"), len(release.ROLES))
            self.assertEqual(stages.count("runtime"), len(release.RUNTIME_ROLES))
            self.assertTrue(all(call.kwargs["rollout"] for call in check.call_args_list if call.args[2] == "config"))

    def test_first_release_can_resume_all_ready_roles_at_the_verified_digest(self):
        cluster = FakeCluster()
        manifests = {role: cluster.candidate(role) for role in ROLES}
        digest = OLD.split("@")[1]

        def kube(context, operation, *args, **kw):
            if args[:2] == ("get", "pods"):
                return json.dumps({"items": [cluster.pod(role, False) for role in ROLES]})
            return cluster.kubectl(context, operation, *args, **kw)

        with patch.object(release, "kubectl", side_effect=kube):
            deployments, _ = release.prepare_runtime_resume("test-ack", manifests, NEW, digest)
            self.assertEqual(deployments, cluster.live)
            with self.assertRaises(release.VerificationError):
                release.prepare_runtime_resume("test-ack", manifests, NEW, NEW.split("@")[1])
            self.assertFalse(any(event.startswith("patch:") for event in cluster.events))

    def test_production_smoke_uses_a_private_gateway_only_for_its_own_job(self):
        with tempfile.TemporaryDirectory() as directory:
            identity = Path(directory) / "identity"
            identity.write_text("SMOKE_USER_ID=00000000-0000-0000-0000-000000000001\n"
                                "SMOKE_WORKSPACE_ID=00000000-0000-0000-0000-000000000002\n")
            with (patch.dict(release.os.environ, {"HUAHUO_PRODUCTION_GATEWAY_IP": "10.0.0.5"}),
                  patch.object(release, "read_workload", return_value=FakeCluster().candidate("api")),
                  patch.object(release, "create_job") as job, patch.object(release, "wait_for_job", return_value=True)):
                release.production_smoke("production", NEW, identity, "smoke")
                self.assertEqual(job.call_args.args[3]["hostAliases"],
                                 [{"ip": "10.0.0.5", "hostnames": ["api.huahuoai.net"]}])
                with patch.dict(release.os.environ, {"HUAHUO_PRODUCTION_GATEWAY_IP": "127.0.0.1"}):
                    with self.assertRaises(release.VerificationError):
                        release.production_smoke("production", NEW, identity, "smoke")
                job.assert_called_once()

    def test_smoke_identity_rejects_extra_fields_before_creating_a_job(self):
        with tempfile.TemporaryDirectory() as directory:
            identity = Path(directory) / "identity"
            identity.write_text("SMOKE_USER_ID=00000000-0000-0000-0000-000000000001\n"
                                "SMOKE_WORKSPACE_ID=00000000-0000-0000-0000-000000000002\n"
                                "SMOKE_ACCESS_TOKEN=unexpected\n")
            with patch.object(release, "read_workload") as read:
                with self.assertRaises(release.VerificationError):
                    release.production_smoke("production", NEW, identity, "smoke")
                read.assert_not_called()

    def test_service_selection_cannot_enable_partial_bootstrap(self):
        cluster = FakeCluster()
        before = copy.deepcopy(cluster.live)
        arguments = ["verify-candidate.py", "--context", "test-ack", "--image", NEW, "--bootstrap-empty-db",
                     "--expected-db-host", "db.test.invalid", "--expected-database", "huahuo-test",
                     "--services", "admin"]

        with (patch.object(release.sys, "argv", arguments),
              patch.object(release, "kubectl", cluster.kubectl),
              patch.object(release, "read_workload", side_effect=AssertionError("bootstrap reached Kubernetes"))):
            try:
                result = release.main()
            except SystemExit as failure:
                result = failure.code

        self.assertNotEqual(result, 0)
        self.assertEqual(cluster.live, before)
        self.assertEqual(cluster.events, [])


if __name__ == "__main__":
    unittest.main()
