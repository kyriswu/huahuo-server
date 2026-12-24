import copy
import importlib.util
import unittest
from pathlib import Path


spec = importlib.util.spec_from_file_location("release_state", Path(__file__).with_name("release-state.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

DEPLOYED_SHA = "1" * 40
CANDIDATE_SHA = "2" * 40
NEXT_SHA = "3" * 40
OLD_DIGEST = "sha256:" + "a" * 64
NEW_DIGEST = "sha256:" + "b" * 64
NEXT_DIGEST = "sha256:" + "c" * 64
REPOSITORY = "registry.example/huahuo/server"
ROLE_DIGESTS = {role: "sha256:" + str(index) * 64
                for index, role in enumerate(("worker", "scheduler", "api", "admin", "h5"), 1)}
SERVICES = ("worker", "scheduler", "api-server", "admin", "h5")


def plan(services=("admin",), *, base_revision=DEPLOYED_SHA, migrations=(), changes=()):
    return {"version": 1, "id": "selection-test", "baseRevision": base_revision, "services": list(services),
            "database": {"migrations": list(migrations)},
            "configuration": {"mode": "candidate", "changes": copy.deepcopy(list(changes))}}


def deployed_state(*, has_h5=True):
    return {"version": 1, "sha": DEPLOYED_SHA, "status": "deployed", "digest": OLD_DIGEST,
            "roleDigests": {role: digest for role, digest in ROLE_DIGESTS.items() if has_h5 or role != "h5"}}


def deployments(role_digests):
    return {"items": [{"kind": "Deployment",
            "metadata": {"name": f"huahuo-{role}", "namespace": "ns-applications", "generation": 7},
            "spec": {"replicas": 2, "template": {"spec": {"containers": [
                {"name": role, "image": f"{REPOSITORY}@{digest}"}]}}},
            "status": {"observedGeneration": 7, "replicas": 2, "updatedReplicas": 2, "availableReplicas": 2}}
            for role, digest in role_digests.items()]}


class ReleaseStateTest(unittest.TestCase):
    def test_legacy_digest_expands_to_every_actually_deployed_role(self):
        for has_h5 in (False, True):
            with self.subTest(has_h5=has_h5):
                state = {"version": 1, "sha": DEPLOYED_SHA, "status": "deployed", "digest": OLD_DIGEST}
                prepared = release.prepare(plan(), state, CANDIDATE_SHA, has_h5=has_h5, had_h5=has_h5)

                expected_roles = {"worker", "scheduler", "api", "admin"} | ({"h5"} if has_h5 else set())
                self.assertEqual(prepared["roleDigests"], {role: OLD_DIGEST for role in expected_roles})
                self.assertEqual(prepared["services"], ["admin"])
                self.assertIs(prepared["hasH5"], has_h5)
                self.assertEqual(prepared["baseRevision"], DEPLOYED_SHA)

    def test_role_specific_digests_override_global_digest_and_services_are_canonical(self):
        state = deployed_state()
        prepared = release.prepare(plan(reversed(SERVICES)), state, CANDIDATE_SHA, has_h5=True, had_h5=True)

        self.assertEqual(prepared["roleDigests"], ROLE_DIGESTS)
        self.assertEqual(prepared["services"], list(SERVICES))
        self.assertIs(prepared["hasH5"], True)
        self.assertEqual(prepared["baseRevision"], DEPLOYED_SHA)

    def test_empty_duplicate_and_unknown_service_selections_are_rejected(self):
        for services in ([], ["admin", "admin"], ["migrate"], ["api"], ["unknown"], [""]):
            with self.subTest(services=services):
                with self.assertRaises(ValueError):
                    release.prepare(plan(services), deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True)

    def test_h5_presence_changes_require_a_safe_explicit_selection(self):
        for services, has_h5, had_h5 in ((["h5"], False, False), (["admin"], True, False),
                                          (["admin"], False, True), (["h5"], False, True)):
            with self.subTest(services=services, has_h5=has_h5, had_h5=had_h5):
                with self.assertRaises(ValueError):
                    release.prepare(plan(services), deployed_state(has_h5=had_h5), CANDIDATE_SHA,
                                    has_h5=has_h5, had_h5=had_h5)

    def test_first_h5_release_adds_only_the_h5_digest_to_the_existing_role_map(self):
        state = deployed_state(has_h5=False)
        prepared = release.prepare(plan(["h5"]), state, CANDIDATE_SHA, has_h5=True, had_h5=False)
        self.assertEqual(prepared["roleDigests"], state["roleDigests"])
        self.assertIs(prepared["hasH5"], True)

        record = release.success_record(prepared, CANDIDATE_SHA, NEW_DIGEST)

        self.assertEqual(record["roleDigests"], {**state["roleDigests"], "h5": NEW_DIGEST})
        self.assertEqual(record["updatedRoles"], ["h5"])

    def test_first_web_release_preserves_every_existing_digest(self):
        state = deployed_state()
        result = release.prepare(plan(["web"]), state, CANDIDATE_SHA,
                                 has_h5=True, had_h5=True, has_web=True)
        record = release.success_record(result, CANDIDATE_SHA, NEW_DIGEST)
        self.assertEqual(record["roleDigests"], {**state["roleDigests"], "web": NEW_DIGEST})
        self.assertEqual(record["updatedRoles"], ["web"])
        self.assertTrue(release.matches(record["roleDigests"], deployments(record["roleDigests"]), REPOSITORY))
        later = release.prepare(plan(["admin"], base_revision=CANDIDATE_SHA), record, "e" * 40,
                                has_h5=True, had_h5=True, has_web=True, had_web=True)
        self.assertEqual(later["roleDigests"]["web"], NEW_DIGEST)

    def test_web_requires_explicit_first_release_and_cannot_be_silently_removed(self):
        with self.assertRaises(ValueError):
            release.prepare(plan(["admin"]), deployed_state(), CANDIDATE_SHA,
                            has_h5=True, had_h5=True, has_web=True)
        with self.assertRaises(ValueError):
            release.prepare(plan(["web"]), deployed_state(), CANDIDATE_SHA,
                            has_h5=True, had_h5=True, has_web=False)
        state = deployed_state()
        state["roleDigests"]["web"] = NEW_DIGEST
        with self.assertRaises(ValueError):
            release.prepare(plan(["admin"]), state, CANDIDATE_SHA,
                            has_h5=True, had_h5=True, has_web=False, had_web=True)

    def test_stale_base_revision_rejects_but_replay_uses_the_actual_deployed_sha(self):
        stale_plan = plan(base_revision=NEXT_SHA)
        with self.assertRaises(ValueError):
            release.prepare(stale_plan, deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True)

        state = deployed_state()
        state["sha"] = CANDIDATE_SHA
        prepared = release.prepare(plan(), state, CANDIDATE_SHA, has_h5=True, had_h5=True)

        self.assertEqual(prepared["baseRevision"], CANDIDATE_SHA)
        self.assertEqual(prepared["roleDigests"], ROLE_DIGESTS)

    def test_invalid_shas_status_digests_and_per_role_maps_are_rejected(self):
        for field, value in (("sha", "HEAD"), ("status", "failed"), ("digest", "sha256:short"),
                             ("roleDigests", {**ROLE_DIGESTS, "worker": "sha256:short"}),
                             ("roleDigests", {role: digest for role, digest in ROLE_DIGESTS.items() if role != "h5"}),
                             ("roleDigests", {**ROLE_DIGESTS, "api-server": OLD_DIGEST}),
                             ("roleDigests", None)):
            with self.subTest(field=field, value=value):
                state = deployed_state()
                state[field] = value
                with self.assertRaises(ValueError):
                    release.prepare(plan(), state, CANDIDATE_SHA, has_h5=True, had_h5=True)
        with self.subTest(candidate_sha="not-a-sha"):
            with self.assertRaises(ValueError):
                release.prepare(plan(), deployed_state(), "not-a-sha", has_h5=True, had_h5=True)
        with self.subTest(unexpected_h5_in_previous_role_map=True):
            with self.assertRaises(ValueError):
                release.prepare(plan(), deployed_state(), CANDIDATE_SHA, has_h5=False, had_h5=False)

    def test_database_migrations_require_all_database_roles_without_forcing_h5(self):
        migration = ["0042_selection.sql"]
        with self.assertRaises(ValueError):
            release.prepare(plan(["admin"], migrations=migration), deployed_state(), CANDIDATE_SHA,
                            has_h5=True, had_h5=True)

        prepared = release.prepare(plan(SERVICES[:-1], migrations=migration), deployed_state(), CANDIDATE_SHA,
                                   has_h5=True, had_h5=True)

        self.assertEqual(prepared["services"], list(SERVICES[:-1]))
        self.assertEqual(prepared["automaticMigrations"], [])
        record = release.success_record(prepared, CANDIDATE_SHA, NEW_DIGEST)
        self.assertEqual(record["updatedRoles"], list(SERVICES[:-1]))
        self.assertEqual(record["roleDigests"], {role: ROLE_DIGESTS[role] if role == "h5" else NEW_DIGEST
                                                for role in ROLE_DIGESTS})

    def test_new_rollout_plan_opt_in_and_compatibility_control_automatic_migrations(self):
        candidate = plan(SERVICES[:-1], migrations=["0041_first.sql", "0042_second.sql"])
        candidate["rollout"] = {"mode": "staged"}
        candidate["compatibility"] = dict.fromkeys(("database", "api", "tasks", "configuration"), True)
        prepared = release.prepare(candidate, deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True)
        self.assertEqual(prepared["automaticMigrations"], [41, 42])
        state = {**deployed_state(), "sha": CANDIDATE_SHA}
        replay = release.prepare(candidate, state, CANDIDATE_SHA, has_h5=True, had_h5=True)
        self.assertEqual(replay["automaticMigrations"], [])
        for rollout in ({"mode": "maintenance"}, {"mode": "staged", "pendingPrerequisites": ["pending"]}):
            with self.subTest(rollout=rollout), self.assertRaises(ValueError):
                release.prepare({**candidate, "rollout": rollout}, deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True)
        candidate["compatibility"]["database"] = False
        with self.assertRaises(ValueError):
            release.prepare(candidate, deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True)

    def test_queue_reset_requires_exact_maintenance_compatibility(self):
        candidate = plan(SERVICES[:-1], migrations=["0052_isolate_worker_queues.sql"])
        candidate["id"] = "worker-queue-isolation"
        candidate["database"]["preflightSql"] = "scripts/release/changes/worker-queue-isolation/preflight-db.sql"
        candidate["rollout"] = {"mode": "maintenance"}
        candidate["compatibility"] = {"database": False, "api": True, "tasks": False, "configuration": False}
        def prepare(current):
            return release.prepare(current, deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True, maintenance=True)

        self.assertEqual(prepare(candidate)["maintenanceMigrations"], [52])
        for key in candidate["compatibility"]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                modified = copy.deepcopy(candidate)
                modified["compatibility"][key] = not modified["compatibility"][key]
                prepare(modified)

    def test_docling_pool_requires_drained_maintenance_plan(self):
        candidate = plan(SERVICES[:-1], migrations=["0058_document_ack_single_pool.sql"])
        candidate["id"] = "20261216-document-single-pool"
        candidate["database"]["preflightSql"] = "scripts/release/changes/20261216-document-single-pool/preflight-db.sql"
        candidate["rollout"] = {"mode": "maintenance"}
        candidate["compatibility"] = {"database": False, "api": True, "tasks": False, "configuration": False}

        def prepare(maintenance):
            return release.prepare(candidate, deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True,
                                   maintenance=maintenance)

        with self.assertRaises(ValueError):
            prepare(False)
        self.assertEqual(prepare(True)["maintenanceMigrations"], [58])
        candidate["database"].pop("preflightSql")
        with self.assertRaises(ValueError):
            prepare(True)

    def test_task_closure_requires_maintenance_despite_compatible_database(self):
        candidate = plan(SERVICES[:-1], migrations=["0070_task_outbox_open_order.sql"])
        candidate["id"] = "20261220-task-closure"
        candidate["database"]["preflightSql"] = "scripts/release/changes/20261220-task-closure/preflight-db.sql"
        candidate["rollout"] = {"mode": "maintenance"}
        candidate["compatibility"] = {"database": True, "api": True, "tasks": False, "configuration": True}

        def prepare(current, maintenance=True):
            return release.prepare(current, deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True,
                                   maintenance=maintenance)

        self.assertEqual(prepare(candidate)["maintenanceMigrations"], [70])
        with self.assertRaises(ValueError):
            prepare(candidate, False)
        for key in candidate["compatibility"]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                modified = copy.deepcopy(candidate)
                modified["compatibility"][key] = not modified["compatibility"][key]
                prepare(modified)

    def test_shared_file_documents_require_exact_drained_maintenance_plan(self):
        candidate = plan(SERVICES[:-1], migrations=["0065_shared_file_documents.sql"])
        candidate["id"] = "20261219-shared-file-documents"
        candidate["database"]["preflightSql"] = "scripts/release/changes/20261219-shared-file-documents/preflight-db.sql"
        candidate["rollout"] = {"mode": "maintenance"}
        candidate["compatibility"] = {"database": False, "api": False, "tasks": False, "configuration": True}

        def prepare(current, maintenance=True):
            return release.prepare(current, deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True,
                                   maintenance=maintenance)

        with self.assertRaises(ValueError):
            prepare(candidate, False)
        self.assertEqual(prepare(candidate)["maintenanceMigrations"], [65])
        for key in candidate["compatibility"]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                modified = copy.deepcopy(candidate)
                modified["compatibility"][key] = not modified["compatibility"][key]
                prepare(modified)
        candidate["database"].pop("preflightSql")
        with self.assertRaises(ValueError):
            prepare(candidate)

    def test_active_configuration_changes_cannot_target_an_unselected_service(self):
        for operation in ("add", "change", "remove"):
            with self.subTest(operation=operation):
                changes = [{"key": "WORKER_SETTING", "operation": operation, "roles": ["worker", "migrate"],
                            "required": True, "hasDefault": False}]
                with self.assertRaises(ValueError):
                    release.prepare(plan(["admin"], changes=changes), deployed_state(), CANDIDATE_SHA,
                                    has_h5=True, had_h5=True)

    def test_inactive_removal_and_migrate_configuration_do_not_force_runtime_restarts(self):
        changes = [{"key": "ADMIN_SETTING", "operation": "change", "roles": ["admin", "migrate"],
                    "required": True, "hasDefault": False},
                   {"key": "REMOVED_WORKER_SETTING", "operation": "remove", "roles": ["worker"],
                    "required": False, "hasDefault": False}]
        prepared = release.prepare(plan(["admin"], changes=changes), deployed_state(), CANDIDATE_SHA,
                                   has_h5=True, had_h5=True)

        self.assertEqual(prepared["services"], ["admin"])

    def test_consecutive_h5_then_admin_release_preserves_every_unselected_digest(self):
        prepared = release.prepare(plan(["h5"]), deployed_state(), CANDIDATE_SHA, has_h5=True, had_h5=True)
        h5_record = release.success_record(prepared, CANDIDATE_SHA, NEW_DIGEST)

        self.assertEqual(h5_record["roleDigests"], {**ROLE_DIGESTS, "h5": NEW_DIGEST})
        self.assertEqual(h5_record["updatedRoles"], ["h5"])
        self.assertEqual(h5_record["digest"], NEW_DIGEST)
        self.assertEqual(h5_record["sha"], CANDIDATE_SHA)
        self.assertEqual(h5_record["status"], "deployed")
        self.assertEqual(h5_record["version"], 1)

        prepared = release.prepare(plan(["admin"], base_revision=CANDIDATE_SHA), h5_record, NEXT_SHA,
                                   has_h5=True, had_h5=True)
        admin_record = release.success_record(prepared, NEXT_SHA, NEXT_DIGEST)

        self.assertEqual(admin_record["roleDigests"], {**ROLE_DIGESTS, "h5": NEW_DIGEST, "admin": NEXT_DIGEST})
        self.assertEqual(admin_record["updatedRoles"], ["admin"])
        self.assertEqual(admin_record["digest"], NEXT_DIGEST)
        self.assertEqual(admin_record["sha"], NEXT_SHA)
        self.assertEqual(admin_record["status"], "deployed")
        self.assertEqual(admin_record["version"], 1)

    def test_matches_requires_the_exact_ready_workload_set_and_each_role_digest(self):
        for has_h5 in (False, True):
            with self.subTest(matching_role_set_has_h5=has_h5):
                digests = deployed_state(has_h5=has_h5)["roleDigests"]
                self.assertTrue(release.matches(digests, deployments(digests), REPOSITORY))

        for drift in ("missing", "duplicate", "unexpected", "unselected-worker-digest", "wrong-container-name",
                      "duplicate-role-container", "observedGeneration", "replicas", "updatedReplicas", "availableReplicas"):
            with self.subTest(drift=drift):
                live = deployments(ROLE_DIGESTS)
                worker = live["items"][0]
                containers = worker["spec"]["template"]["spec"]["containers"]
                if drift == "missing":
                    live["items"].pop()
                elif drift == "duplicate":
                    live["items"].append(copy.deepcopy(worker))
                elif drift == "unexpected":
                    extra = copy.deepcopy(worker)
                    extra["metadata"]["name"] = "huahuo-migrate"
                    live["items"].append(extra)
                elif drift == "unselected-worker-digest":
                    containers[0]["image"] = f"{REPOSITORY}@{NEW_DIGEST}"
                elif drift == "wrong-container-name":
                    containers[0]["name"] = "admin"
                elif drift == "duplicate-role-container":
                    containers.append(copy.deepcopy(containers[0]))
                else:
                    worker["status"][drift] -= 1
                self.assertFalse(release.matches(ROLE_DIGESTS, live, REPOSITORY))


    def test_unselected_h5_readiness_can_be_omitted_but_digest_and_backend_health_cannot(self):
        live = deployments(ROLE_DIGESTS)
        h5 = live["items"][-1]
        h5["status"]["availableReplicas"] = 0
        self.assertFalse(release.matches(ROLE_DIGESTS, live, REPOSITORY))
        self.assertTrue(release.matches(ROLE_DIGESTS, live, REPOSITORY, allow_unready_h5=True))
        h5["spec"]["template"]["spec"]["containers"][0]["image"] = f"{REPOSITORY}@{NEW_DIGEST}"
        self.assertFalse(release.matches(ROLE_DIGESTS, live, REPOSITORY, allow_unready_h5=True))
        h5["spec"]["template"]["spec"]["containers"][0]["image"] = f"{REPOSITORY}@{ROLE_DIGESTS['h5']}"
        live["items"][0]["status"]["availableReplicas"] = 0
        self.assertFalse(release.matches(ROLE_DIGESTS, live, REPOSITORY, allow_unready_h5=True))

    def test_paused_queue_recovery_requires_every_old_digest_and_a_paused_runtime(self):
        live = deployments(ROLE_DIGESTS)
        for deployment in live["items"][:-1]:
            deployment["spec"]["replicas"] = 0
            deployment["status"] = {"observedGeneration": 7}
        self.assertFalse(release.matches(ROLE_DIGESTS, live, REPOSITORY))
        self.assertTrue(release.matches(ROLE_DIGESTS, live, REPOSITORY, paused_runtime=True))
        live["items"][0]["status"]["replicas"] = 1  # The maintenance drain checks actual Pods before SQL.
        live["items"][0]["spec"]["replicas"] = 1
        self.assertTrue(release.matches(ROLE_DIGESTS, live, REPOSITORY, paused_runtime=True))
        self.assertFalse(release.matches(ROLE_DIGESTS, deployments(ROLE_DIGESTS), REPOSITORY, paused_runtime=True))
        live["items"][0]["spec"]["template"]["spec"]["containers"][0]["image"] = f"{REPOSITORY}@{NEW_DIGEST}"
        self.assertFalse(release.matches(ROLE_DIGESTS, live, REPOSITORY, paused_runtime=True))


if __name__ == "__main__":
    unittest.main()
