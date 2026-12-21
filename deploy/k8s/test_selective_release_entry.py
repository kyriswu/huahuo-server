"""Exercise the real ACK release entry against a closed, offline fake host."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


CONTROL = Path(__file__).resolve().parent
ROLES = ("worker", "scheduler", "api", "admin", "h5")
REPOSITORY = "huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/fixture/server"
BASE_SHA, H5_SHA, ADMIN_SHA = (digit * 40 for digit in "123")
BASE_DIGEST, H5_DIGEST, ADMIN_DIGEST = ("sha256:" + digit * 64 for digit in "abc")

# Every potentially remote command is replaced. Unknown arguments fail instead
# of falling through to a real Git remote, cluster, registry, or HTTP endpoint.
HOST_STUB = r'''
import json, os, sys
from pathlib import Path

command, args = Path(sys.argv[0]).name, sys.argv[1:]
fixture = json.loads(Path(os.environ["FAKE_RELEASE_FIXTURE"]).read_text())
def fail():
    sys.exit(f"unexpected offline {command} invocation: {args!r}")

if command == "flock":
    if args != ["-n", "9"]:
        fail()
elif command == "git":
    if args[:2] != ["-C", os.environ["HUAHUO_TEST_SOURCE_CHECKOUT"]]:
        fail()
    args = args[2:]
    if args == ["fetch", "--quiet", "--no-tags", "origin", "refs/heads/test"]:
        pass
    elif args == ["ls-remote", "--exit-code", "origin", "refs/heads/main"]:
        print("4" * 40 + "\trefs/heads/main")
    elif args == ["rev-parse", "--verify", "FETCH_HEAD"]:
        moved = Path(os.environ["HUAHUO_TEST_ACK_STATE_DIR"]) / "moved-tip"
        print(moved.read_text() if moved.exists() else os.environ["FAKE_RELEASE_TIP"])
    elif len(args) == 2 and args[0] == "show":
        sha, separator, path = args[1].partition(":")
        if not separator or path != "scripts/release/plan.json" or sha not in fixture:
            fail()
        print(json.dumps(fixture[sha]["plan"]))
    elif len(args) == 3 and args[:2] == ["cat-file", "-e"]:
        sha, separator, path = args[2].partition(":")
        if not separator or path != "src/entrypoints/h5.ts" or sha not in fixture:
            fail()
        sys.exit(0 if fixture[sha]["h5"] else 1)
    else:
        fail()
elif command == "kubectl":
    expected = ["--context", "offline-test", "--namespace", "ns-applications", "--request-timeout=8s"]
    if args[:len(expected)] != expected:
        fail()
    args = args[len(expected):]
    if args == ["logs", "job/huahuo-migrate-4twml", "--limit-bytes=4096"]:
        print(json.dumps({"service": "migrate", "failedVersion": 52, "code": "TEST_QUEUE_RESET_SCOPE_INVALID"}))
        sys.exit(0)
    if args[:2] != ["get", "deployment"] or args[-2:] != ["-o", "json"]:
        fail()
    names = args[2:-2]
    allowed = {"huahuo-" + role for role in ("worker", "scheduler", "api", "admin", "h5")}
    if not names or len(set(names)) != len(names) or not set(names) <= allowed:
        fail()
    cluster = Path(os.environ["FAKE_RELEASE_CLUSTER"])
    print(json.dumps({"apiVersion": "v1", "kind": "List", "items": [
        json.loads((cluster / (name.removeprefix("huahuo-") + ".json")).read_text()) for name in names]}))
elif command == "curl":
    options, urls = {}, []
    index = 0
    while index < len(args):
        argument = args[index]
        if argument in ("--silent", "--show-error", "--fail", "-fsS"):
            index += 1
        elif argument in ("--noproxy", "--resolve", "--max-time", "--max-filesize", "-o", "-w") and index + 1 < len(args):
            options[argument] = args[index + 1]
            index += 2
        elif argument.startswith("https://"):
            urls.append(argument)
            index += 1
        else:
            fail()
    if len(urls) != 1:
        fail()
    url = urls[0]
    if url.startswith("https://h5-test.") and os.environ.get("FAKE_H5_UNREACHABLE") == "true":
        sys.exit(1)
    if "--resolve" not in options and options.get("--max-time") == "8":
        if url == "https://h5-test.hzkeyouxiang.cn/" and "-o" in options:
            after_rollout = Path(os.environ["FAKE_RELEASE_UPDATES"]).exists()
            unhealthy = os.environ.get("FAKE_EMPTY_H5") == ("after" if after_rollout else "before")
            Path(options["-o"]).write_text("" if unhealthy else '<script type="module" crossorigin src="/assets/index-test.js"></script>')
            print("200", end="")
        elif url == "https://h5-test.hzkeyouxiang.cn/assets/index-test.js" and "-o" in options:
            if os.environ.get("FAKE_H5_MODULE_MISSING") == "true":
                sys.exit(1)
            Path(options["-o"]).write_text("export {};")
            print("200 application/javascript", end="")
        elif url in ("https://test-api.hzkeyouxiang.cn/health/ready", "https://h5-test.hzkeyouxiang.cn/health/ready"):
            service = "h5" if url.startswith("https://h5-") else "api-server"
            print(json.dumps({"success": True, "data": {"service": service, "status": "ready"}}))
        else:
            fail()
        sys.exit(0)
    if options.get("--noproxy") != "*":
        fail()
    if url.startswith("https://api.github.com/repos/kyriswu/huahuo-server/actions/"):
        if options != {"--noproxy": "*", "--max-time": "12"}:
            fail()
        if "/runs?" in url and "head_sha=" + os.environ["FAKE_RELEASE_TIP"] + "&" in url:
            print(json.dumps({"workflow_runs": [{"head_sha": os.environ["FAKE_RELEASE_TIP"], "head_branch": "test",
                  "event": "push", "status": "completed", "conclusion": "success", "head_repository": {"id": 1415659399},
                  "path": ".github/workflows/release-smoke-check.yml"}]}))
        elif url.rsplit("/", 1)[1] in ("101", "102", "103"):
            run = int(url.rsplit("/", 1)[1])
            candidate = "2" * 40
            title = "Test ACK maintenance " + candidate if run != 102 else "Test ACK acceptance " + candidate + " 101"
            print(json.dumps({"id": run, "status": "in_progress", "event": "workflow_dispatch",
                "run_attempt": 1, "path": ".github/workflows/test-server-release.yml", "head_branch": "main",
                "head_sha": "4" * 40, "repository": {"id": 1415659399}, "head_repository": {"id": 1415659399},
                "actor": {"id": int(os.environ.get("FAKE_RELEASE_ACTOR", "5120703"))},
                "triggering_actor": {"id": 5120703}, "display_title": title}))
        else:
            fail()
        sys.exit(0)
    if options.get("--max-time") not in ("5", "8"):
        fail()
    host = "h5-test.hzkeyouxiang.cn" if url.startswith("https://h5-test.") else "test-api.hzkeyouxiang.cn"
    if options.get("--resolve") != host + ":443:127.0.0.1":
        fail()
    if url == "https://test-api.hzkeyouxiang.cn/api/v1/me/status":
        if "-o" not in options or options.get("-w") != "%{http_code}":
            fail()
        Path(options["-o"]).write_text(json.dumps({"success": False, "error": {"code": "UNAUTHORIZED"}}))
        print("401", end="")
    elif url in ("https://test-api.hzkeyouxiang.cn/health/live", "https://test-api.hzkeyouxiang.cn/health/ready",
                 "https://h5-test.hzkeyouxiang.cn/health/ready"):
        if "-o" in options or "-w" in options:
            fail()
        print(json.dumps({"success": True, "data": {"service": "h5" if host.startswith("h5-") else "api-server",
                                                   "status": url.rsplit("/", 1)[1]}}))
    else:
        fail()
elif command == "docker":
    if args[:4] == ["run", "--rm", "--network", "host"]:
        prefix = ["run", "--rm", "--network", "host", "--read-only", "--cap-drop", "ALL",
                  "--security-opt", "no-new-privileges:true", "--add-host", "test-api.hzkeyouxiang.cn:127.0.0.1",
                  "--env-file", os.environ["HUAHUO_TEST_ACK_SMOKE_ENV"], "--env", "SMOKE_BASE_URL=https://test-api.hzkeyouxiang.cn",
                  "--env", "SMOKE_REPORT_PATH=", "--env", "GITHUB_STEP_SUMMARY=", "--entrypoint", "node"]
        if args[:len(prefix)] != prefix or len(args) != len(prefix) + 2 or args[-1] != "/app/scripts/release/smoke.mjs":
            fail()
        image = args[-2]
        log = Path(os.environ["HUAHUO_TEST_ACK_STATE_DIR"]) / "auth-calls"
        with log.open("a") as stream:
            print(image, file=stream)
        sys.exit(1 if image == os.environ.get("FAKE_FAIL_SMOKE_IMAGE") else 0)
    prefix = ["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
              "--security-opt", "no-new-privileges:true", "--env", "APP_ENV=test", "--env", "SERVICE_ROLE=h5",
              "--env", "HOST=0.0.0.0", "--env", "PORT=3000", "--env", "H5_PUBLIC_BASE_URL=https://h5-test.hzkeyouxiang.cn"]
    image = os.environ["HUAHUO_TEST_ACR_REPOSITORY"] + "@" + os.environ["FAKE_RELEASE_DIGEST"]
    if args[:len(prefix)] != prefix or args[len(prefix):-1] != [image, "node", "--input-type=module", "-e"]:
        fail()
else:
    fail()
'''

CHILD_STUB = r'''
import argparse, json, os
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--context", required=True)
parser.add_argument("--image", required=True)
is_verifier = Path(__file__).name == "verify-candidate.py"
if is_verifier:
    parser.add_argument("--services", nargs="+", choices=("worker", "scheduler", "api-server", "admin", "h5"))
    parser.add_argument("--rollout-existing", action="store_true", required=True)
    parser.add_argument("--check-external", action="store_true")
    parser.add_argument("--rollout-deadline", type=int, required=True)
    parser.add_argument("--expected-db-host", required=True)
    parser.add_argument("--expected-db-port", required=True)
    parser.add_argument("--expected-database", required=True)
    parser.add_argument("--failure-report", required=True)
    parser.add_argument("--maintenance-migrations")
    parser.add_argument("--rollout-timeout", type=int)
    parser.add_argument("--resume-queue-maintenance", action="store_true")
else:
    parser.add_argument("--check-only", action="store_true")
args = parser.parse_args()
expected_image = os.environ["HUAHUO_TEST_ACR_REPOSITORY"] + "@" + os.environ["FAKE_RELEASE_DIGEST"]
assert args.context == "offline-test" and args.image == expected_image
if is_verifier:
    assert args.check_external == (os.environ.get("FAKE_EXPECT_EXTERNAL") == "true")
    assert args.resume_queue_maintenance == (os.environ.get("FAKE_EXPECT_RESUME") == "true")
    assert (args.expected_db_host, args.expected_db_port, args.expected_database) == ("offline.db.invalid", "5432", "offline_test")
    # Preserve the existing verifier CLI contract: absence of --services means
    # the four database roles. H5 belongs to the separate child entry.
    services = args.services if args.services is not None else ("worker", "scheduler", "api-server", "admin")
    selected = ["api" if service == "api-server" else service for service in services if service != "h5"]
    if args.maintenance_migrations:
        assert args.rollout_timeout == 300 and set(selected) == {"worker", "scheduler", "api", "admin"}
        last_applied = int(os.environ.get("FAKE_LAST_APPLIED", json.loads(args.maintenance_migrations)[-1]))
        Path(args.failure_report).write_text(json.dumps({"database": "complete", "lastApplied": last_applied,
                                                        "deployments": "complete"}))
    else:
        timings = {"preflight": 1, "migration": 0, "verification": 2, "rollout": 3}
        Path(args.failure_report).write_text(json.dumps({"timings": timings}))
else:
    selected = [] if args.check_only else ["h5"]
cluster = Path(os.environ["FAKE_RELEASE_CLUSTER"])
for role in selected:
    path = cluster / (role + ".json")
    deployment = json.loads(path.read_text())
    deployment["metadata"]["generation"] += 1
    deployment["metadata"]["resourceVersion"] = str(int(deployment["metadata"]["resourceVersion"]) + 1)
    deployment["spec"]["template"]["spec"]["containers"][0]["image"] = args.image
    deployment["status"]["observedGeneration"] = deployment["metadata"]["generation"]
    if is_verifier and args.resume_queue_maintenance:
        deployment["spec"]["replicas"] = 1
        deployment["status"].update(replicas=1, updatedReplicas=1, availableReplicas=1)
    path.write_text(json.dumps(deployment, sort_keys=True) + "\n")
    if os.environ.get("MOVE_TIP_DURING_ROLLOUT"):
        (Path(os.environ["HUAHUO_TEST_ACK_STATE_DIR"]) / "moved-tip").write_text(os.environ["MOVE_TIP_DURING_ROLLOUT"])
    with Path(os.environ["FAKE_RELEASE_UPDATES"]).open("a") as updates:
        updates.write(json.dumps({"role": role, "image": args.image}) + "\n")
'''


def plan(services, base_revision):
    return {"version": 1, "id": "offline-selective-release", "baseRevision": base_revision, "smoke": "health", "services": services,
            "database": {"migrations": []}, "configuration": {"mode": "candidate", "changes": []}}


class SelectiveReleaseEntryTests(unittest.TestCase):
    def setUp(self):
        if shutil.which("jq") is None:
            self.skipTest("the release entry requires an existing jq installation")
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.control = root / "control"
        self.control.mkdir()
        shutil.copy2(CONTROL / "verify-from-ecs.sh", self.control)
        shutil.copy2(CONTROL / "check-test-public.sh", self.control)
        shutil.copy2(CONTROL / "release-progress.sh", self.control)
        shutil.copy2(CONTROL / "release_progress.py", self.control)
        (self.control / "refresh-test-credentials.sh").write_text(
            '#!/usr/bin/env bash\nset -euo pipefail\n'
            'if [[ ${FAKE_RELEASE_CREDENTIAL_FAILURE:-false} == true ]]; then\n'
            '  echo TEST_ACK_CREDENTIAL_TOKEN_ISSUE_FAILED >&2; exit 1\nfi\n'
            'printf fresh > "$3"\necho TEST_ACK_CREDENTIAL_REFRESHED\n')
        if (CONTROL / "release-state.py").exists():
            shutil.copy2(CONTROL / "release-state.py", self.control)
            shutil.copy2(CONTROL / "test-maintenance-plans.json", self.control)
        (self.control / "test-release-scope.py").write_text('print("server")\n')
        (self.control / "build-and-push.sh").write_text(
            '#!/usr/bin/env bash\nset -euo pipefail\n'
            '[[ $# == 3 && "$1" == "$FAKE_RELEASE_TIP" && "$2" == "$HUAHUO_TEST_ACR_REPOSITORY" ]]\n'
            'if [[ -n "${MOVE_TIP_AT_BUILD:-}" ]]; then printf "%s" "$MOVE_TIP_AT_BUILD" >"$HUAHUO_TEST_ACK_STATE_DIR/moved-tip"; fi\n'
            'printf "%s@%s\\n" "$2" "$FAKE_RELEASE_DIGEST"\n')
        for child in ("verify-candidate.py", "release-h5.py"):
            (self.control / child).write_text(CHILD_STUB)
        binaries = root / "bin"
        binaries.mkdir()
        for command in ("git", "kubectl", "curl", "docker", "flock"):
            executable = binaries / command
            executable.write_text("#!" + sys.executable + "\n" + HOST_STUB)
            executable.chmod(0o755)
        source = root / "source"
        source.mkdir()
        self.state = root / "state"
        self.state.mkdir()
        self.cluster = root / "cluster"
        self.cluster.mkdir()
        self.updates = root / "updates.jsonl"
        for role in ROLES:
            deployment = {
                "apiVersion": "apps/v1", "kind": "Deployment",
                "metadata": {"name": "huahuo-" + role, "namespace": "ns-applications", "uid": role + "-uid",
                             "generation": 7, "resourceVersion": "101", "labels": {"app.kubernetes.io/component": role}},
                "spec": {"replicas": 2, "selector": {"matchLabels": {"component": role}},
                         "template": {"metadata": {"labels": {"component": role}, "annotations": {"fixture": "preserve"}},
                                      "spec": {"serviceAccountName": "sa-huahuo-server", "containers": [
                                          {"name": role, "image": f"{REPOSITORY}@{BASE_DIGEST}",
                                           "env": [{"name": "SERVICE_ROLE", "value": role}],
                                           "resources": {"requests": {"cpu": "10m", "memory": "32Mi"}}}]}}},
                "status": {"observedGeneration": 7, "replicas": 2, "updatedReplicas": 2,
                           "readyReplicas": 2, "availableReplicas": 2}}
            (self.cluster / (role + ".json")).write_text(json.dumps(deployment, sort_keys=True) + "\n")
        fixture = root / "fixture.json"
        fixture.write_text(json.dumps({
            BASE_SHA: {"h5": True, "plan": plan(list(ROLES), BASE_SHA)},
            H5_SHA: {"h5": True, "plan": plan(["h5"], BASE_SHA)},
            ADMIN_SHA: {"h5": True, "plan": plan(["admin"], H5_SHA)},
        }))
        self.env = {
            **os.environ, "PATH": str(binaries) + os.pathsep + os.environ["PATH"],
            "HUAHUO_TEST_SOURCE_CHECKOUT": str(source), "HUAHUO_TEST_ACR_REPOSITORY": REPOSITORY,
            "HUAHUO_TEST_ACK_CONTEXT": "offline-test", "HUAHUO_TEST_ACK_STATE_DIR": str(self.state),
            "HUAHUO_TEST_ACK_BOOTSTRAP_EMPTY_DB": "false", "HUAHUO_TEST_ACK_SMOKE_ENV": "",
            "HUAHUO_TEST_ACK_EXPECTED_DB_HOST": "offline.db.invalid", "HUAHUO_TEST_ACK_EXPECTED_DB_PORT": "5432",
            "HUAHUO_TEST_ACK_EXPECTED_DATABASE": "offline_test", "FAKE_RELEASE_FIXTURE": str(fixture),
            "FAKE_RELEASE_CLUSTER": str(self.cluster), "FAKE_RELEASE_UPDATES": str(self.updates),
        }

    def initial_record(self, *, legacy):
        record = {"version": 1, "sha": BASE_SHA, "status": "deployed", "digest": BASE_DIGEST}
        if not legacy:
            record["roleDigests"] = {role: BASE_DIGEST for role in ROLES}
        (self.state / "first-release.json").write_text(json.dumps(record))

    def snapshot(self):
        return {role: (self.cluster / (role + ".json")).read_bytes() for role in ROLES}

    def run_release(self, sha, digest, *, run=None, tip=None, actor="5120703"):
        return subprocess.run(
            ["bash", str(self.control / "verify-from-ecs.sh"), f"{sha}.{run}" if run else sha, "--rollout"],
            env={**self.env, "FAKE_RELEASE_TIP": tip or sha, "FAKE_RELEASE_DIGEST": digest, "FAKE_RELEASE_ACTOR": actor,
                 # This suite exercises the inner, pinned entry. The archive handoff has its own Git fixture.
                 "HUAHUO_TEST_CONTROL_RUN": str(run or "")},
            capture_output=True, text=True, timeout=20)

    def release(self, sha, digest):
        result = self.run_release(sha, digest)
        logs = "\n".join(path.read_text() for path in self.state.glob("verify.*"))
        self.assertEqual(result.returncode, 0, f"{result.stdout}\n{result.stderr}\n{logs}")
        receipt = {"version": 1, "sha": sha, "status": "deployed", "digest": digest}
        actual = json.loads(result.stdout)
        deployment = actual.pop("deployment")
        self.assertEqual(actual, receipt)
        self.assertLessEqual(deployment["startedAt"], deployment["finishedAt"])
        self.assertEqual(deployment["services"], json.loads((self.state / "last-release.json").read_text())["updatedRoles"])

    def test_head_advance_during_build_stops_before_migrations_and_rollout(self):
        self.initial_record(legacy=False)
        before = self.snapshot()
        self.env["MOVE_TIP_AT_BUILD"] = ADMIN_SHA
        result = self.run_release(H5_SHA, H5_DIGEST)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["stage"], "source")
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(self.updates.exists())
        self.assertFalse((self.state / "last-release.json").exists())

    def test_head_advance_during_rollout_finishes_the_pinned_release_then_accepts_its_successor(self):
        self.initial_record(legacy=False)
        self.env["MOVE_TIP_DURING_ROLLOUT"] = ADMIN_SHA
        self.release(H5_SHA, H5_DIGEST)
        del self.env["MOVE_TIP_DURING_ROLLOUT"]
        self.release(ADMIN_SHA, ADMIN_DIGEST)
        self.assertEqual([json.loads(line)["role"] for line in self.updates.read_text().splitlines()], ["h5", "admin"])

    def test_same_deployed_sha_recovers_the_actual_digest_without_rebuilding_or_replaying(self):
        self.initial_record(legacy=False)
        self.release(H5_SHA, H5_DIGEST)
        record = self.state / "last-release.json"
        before = record.read_bytes(), self.snapshot(), self.updates.read_bytes()
        (self.control / "build-and-push.sh").write_text("exit 99\n")
        result = self.run_release(H5_SHA, ADMIN_DIGEST)
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = json.loads(result.stdout)
        self.assertEqual((receipt["status"], receipt["digest"]), ("deployed", H5_DIGEST))
        self.assertEqual((record.read_bytes(), self.snapshot(), self.updates.read_bytes()), before)

    def test_forwards_declared_external_checks_without_changing_service_selection(self):
        self.initial_record(legacy=False)
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        data = json.loads(fixture.read_text())
        data[H5_SHA]["plan"]["services"] = ["worker"]
        data[H5_SHA]["plan"]["dependencies"] = [{"name": "offline-dependency"}]
        fixture.write_text(json.dumps(data))
        self.env["FAKE_EXPECT_EXTERNAL"] = "true"
        self.env["FAKE_H5_UNREACHABLE"] = "true"
        h5 = self.cluster / "h5.json"
        deployment = json.loads(h5.read_text())
        deployment["status"]["availableReplicas"] = 0
        h5.write_text(json.dumps(deployment))
        self.release(H5_SHA, H5_DIGEST)
        record = json.loads((self.state / "last-release.json").read_text())
        self.assertEqual(record["updatedRoles"], ["worker"])
        self.assertEqual(record["roleDigests"]["h5"], BASE_DIGEST)
        timings = record["deployment"]["timings"]
        self.assertEqual([timings[key] for key in ("preflight", "migration", "verification", "rollout")], [1, 0, 2, 3])
        self.assertGreaterEqual(timings["build"], 0)
        self.assertGreaterEqual(timings["post"], 0)

    def test_public_h5_check_requires_the_page_module(self):
        result = subprocess.run(["bash", str(self.control / "check-test-public.sh"), "h5"],
                                env={**self.env, "FAKE_H5_MODULE_MISSING": "true"}, capture_output=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        result = subprocess.run(["bash", str(self.control / "check-test-public.sh"), "h5"],
                                env=self.env, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def authenticated_plan(self):
        self.initial_record(legacy=False)
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        data = json.loads(fixture.read_text())
        data[H5_SHA]["plan"].update(smoke="authenticated", services=["worker"])
        fixture.write_text(json.dumps(data))

    def configure_smoke_account(self):
        account = self.state / "smoke.env"
        account.write_text("offline fixture")
        self.env["HUAHUO_TEST_ACK_SMOKE_ENV"] = str(account)

    def test_missing_or_rejected_credentials_stop_before_rolling(self):
        self.authenticated_plan()
        for configured in (False, True):
            if configured:
                self.configure_smoke_account()
                self.env["FAKE_FAIL_SMOKE_IMAGE"] = f"{REPOSITORY}@{BASE_DIGEST}"
            result = self.run_release(H5_SHA, H5_DIGEST)
            self.assertNotEqual(result.returncode, 0)
            receipt = json.loads(result.stdout)
            self.assertEqual(receipt["stage"], "gateway-preflight")
            self.assertEqual(receipt["reason"], "SMOKE_AUTHENTICATED_CHECK_FAILED" if configured else "SMOKE_ACCOUNT_CONFIG_REQUIRED")
            self.assertFalse(self.updates.exists())
            self.assertFalse((self.state / "last-release.json").exists())

    def test_authentication_precedes_an_automatic_migration(self):
        self.authenticated_plan()
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        data = json.loads(fixture.read_text())
        candidate = data[H5_SHA]["plan"]
        candidate.update(services=["worker", "scheduler", "api-server", "admin"],
                         rollout={"mode": "automatic"},
                         compatibility=dict.fromkeys(("database", "api", "tasks", "configuration"), True))
        candidate["database"]["migrations"] = ["0071_fixture.sql"]
        fixture.write_text(json.dumps(data))
        result = self.run_release(H5_SHA, H5_DIGEST)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["reason"], "SMOKE_ACCOUNT_CONFIG_REQUIRED")
        self.assertFalse(self.updates.exists())
        self.assertFalse((self.state / "last-release.json").exists())

    def test_authenticated_rollout_requires_both_gateway_checks(self):
        self.authenticated_plan()
        # A preceding selective release may have left a different successful API digest.
        record_path = self.state / "first-release.json"
        record = json.loads(record_path.read_text())
        record["roleDigests"]["api"] = ADMIN_DIGEST
        record_path.write_text(json.dumps(record))
        api_path = self.cluster / "api.json"
        api = json.loads(api_path.read_text())
        api["spec"]["template"]["spec"]["containers"][0]["image"] = f"{REPOSITORY}@{ADMIN_DIGEST}"
        api_path.write_text(json.dumps(api))
        self.configure_smoke_account()
        self.release(H5_SHA, H5_DIGEST)
        self.assertEqual((self.state / "auth-calls").read_text().splitlines(),
                         [f"{REPOSITORY}@{ADMIN_DIGEST}", f"{REPOSITORY}@{H5_DIGEST}"])

    def test_failed_candidate_authentication_retains_last_successful_baseline(self):
        self.authenticated_plan()
        self.configure_smoke_account()
        self.env["FAKE_FAIL_SMOKE_IMAGE"] = f"{REPOSITORY}@{H5_DIGEST}"
        previous = (self.state / "first-release.json").read_bytes()
        result = self.run_release(H5_SHA, H5_DIGEST)
        self.assertNotEqual(result.returncode, 0)
        receipt = json.loads(result.stdout)
        self.assertEqual((receipt["stage"], receipt["reason"]), ("gateway-smoke", "SMOKE_AUTHENTICATED_CHECK_FAILED"))
        self.assertTrue(self.updates.exists())
        self.assertFalse((self.state / "last-release.json").exists())
        self.assertEqual((self.state / "first-release.json").read_bytes(), previous)

    def test_api_release_retains_required_h5_gateway_check(self):
        self.initial_record(legacy=False)
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        data = json.loads(fixture.read_text())
        data[H5_SHA]["plan"]["services"] = ["api-server"]
        fixture.write_text(json.dumps(data))
        self.env["FAKE_H5_UNREACHABLE"] = "true"
        result = self.run_release(H5_SHA, H5_DIGEST)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["stage"], "h5-smoke")
        self.assertFalse((self.state / "last-release.json").exists())

    def test_wrong_registry_stops_before_credentials_or_build(self):
        for repository in ("fixture/server", "docker.io/fixture/server"):
            with self.subTest(repository=repository):
                self.env["HUAHUO_TEST_ACR_REPOSITORY"] = repository
                result = self.run_release(BASE_SHA, BASE_DIGEST)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(json.loads(result.stdout)["stage"], "registry")
                self.assertFalse((self.state / "credentials").exists())

    def assert_state_digests(self, sha, digest, expected):
        record = json.loads((self.state / "last-release.json").read_text())
        self.assertEqual(record["sha"], sha)
        self.assertEqual(record["digest"], digest)
        actual = {role: json.loads(raw)["spec"]["template"]["spec"]["containers"][0]["image"].split("@", 1)[1]
                  for role, raw in self.snapshot().items()}
        self.assertEqual(record.get("roleDigests"), expected)
        self.assertEqual(record["roleDigests"], actual)

    def prepare_membership_maintenance(self):
        self.initial_record(legacy=False)
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        data = json.loads(fixture.read_text())
        maintenance = plan(["worker", "scheduler", "api-server", "admin"], BASE_SHA)
        maintenance.update(id="20261210-independent-membership-redemption", rollout={"mode": "maintenance"},
                           compatibility={"database": False, "api": False, "tasks": True, "configuration": True})
        maintenance["database"] = {
            "migrations": ["0028_rename_membership_grants.sql", "0029_independent_redemption_codes.sql",
                           "0030_admin_redemption_codes.sql"],
            "preflightSql": "scripts/release/changes/20261210-independent-membership-redemption/preflight-db.sql",
        }
        data[H5_SHA]["plan"] = maintenance
        data[ADMIN_SHA]["plan"].update(rollout={"mode": "automatic"},
                                      compatibility={key: True for key in ("database", "api", "tasks", "configuration")})
        fixture.write_text(json.dumps(data))

    def test_maintenance_records_the_cutover_and_allows_a_normal_fix(self):
        self.prepare_membership_maintenance()
        before = self.snapshot()
        for failed in (self.run_release(H5_SHA, H5_DIGEST, run=101, actor="2"),
                       self.run_release(H5_SHA, H5_DIGEST, run=101, tip=ADMIN_SHA),
                       self.run_release(H5_SHA, H5_DIGEST, run=102)):
            self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(self.snapshot(), before)
        start = self.run_release(H5_SHA, H5_DIGEST, run=101)
        self.assertEqual(start.returncode, 0, "\n".join(path.read_text() for path in self.state.glob("verify.*")))
        receipt = json.loads(start.stdout)
        deployment = receipt.pop("deployment")
        self.assertLessEqual(deployment["startedAt"], deployment["finishedAt"])
        self.assertEqual(deployment["services"], ["worker", "scheduler", "api-server", "admin"])
        self.assertEqual(receipt, {"version": 1, "sha": H5_SHA, "digest": H5_DIGEST, "status": "deployed",
                                                   "lastApplied": 30, "database": "complete", "deployments": "complete"})
        self.assertEqual(json.loads((self.state / "last-release.json").read_text())["maintenanceRun"], "101")
        self.assertFalse((self.state / "maintenance-pending.json").exists())
        self.assertNotEqual(self.run_release(H5_SHA, H5_DIGEST, run=101).returncode, 0)
        self.release(ADMIN_SHA, ADMIN_DIGEST)
        self.assert_state_digests(ADMIN_SHA, ADMIN_DIGEST, {**dict.fromkeys(ROLES, H5_DIGEST), "h5": BASE_DIGEST, "admin": ADMIN_DIGEST})

    def test_maintenance_honors_its_declared_authenticated_check_before_any_updates(self):
        self.prepare_membership_maintenance()
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        data = json.loads(fixture.read_text())
        data[H5_SHA]["plan"]["smoke"] = "authenticated"
        fixture.write_text(json.dumps(data))
        result = self.run_release(H5_SHA, H5_DIGEST, run=101)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["reason"], "SMOKE_ACCOUNT_CONFIG_REQUIRED")
        self.assertFalse(self.updates.exists())

    def test_rag_maintenance_accepts_only_the_reviewed_0046_and_0047(self):
        self.prepare_membership_maintenance()
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        data = json.loads(fixture.read_text())
        maintenance = data[H5_SHA]["plan"]
        maintenance.update(id="20261214-rag-file-version-order")
        maintenance["compatibility"]["api"] = True
        maintenance["database"]["preflightSql"] = "scripts/release/changes/20261214-rag-file-version-order/preflight-db.sql"
        maintenance["database"]["migrations"] = ["0046_kb_empty_plan_reason.sql", "0048_unapproved.sql"]
        fixture.write_text(json.dumps(data))
        result = self.run_release(H5_SHA, H5_DIGEST, run=101)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["stage"], "baseline")
        self.assertFalse(self.updates.exists())

        maintenance["database"]["migrations"][1] = "0047_rag_file_source_versions.sql"
        fixture.write_text(json.dumps(data))
        result = self.run_release(H5_SHA, H5_DIGEST, run=103)
        self.assertEqual(result.returncode, 0, "\n".join(path.read_text() for path in self.state.glob("verify.*")))
        receipt = json.loads(result.stdout)
        self.assertEqual((receipt["status"], receipt["lastApplied"]), ("deployed", 47))
        self.assertEqual(receipt["deployment"]["services"], ["worker", "scheduler", "api-server", "admin"])
        self.assert_state_digests(H5_SHA, H5_DIGEST, {**dict.fromkeys(ROLES, H5_DIGEST), "h5": BASE_DIGEST})

    def test_queue_recovery_checks_the_paused_baseline_again_after_building(self):
        self.prepare_membership_maintenance()
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        data = json.loads(fixture.read_text())
        maintenance = data[H5_SHA]["plan"]
        maintenance.update(id="worker-queue-isolation", compatibility={
            "database": False, "api": True, "tasks": False, "configuration": False})
        maintenance["database"] = {"migrations": ["0052_isolate_worker_queues.sql"],
                                   "preflightSql": "scripts/release/changes/worker-queue-isolation/preflight-db.sql"}
        fixture.write_text(json.dumps(data))
        for role in ROLES:
            if role == "h5":
                continue
            path = self.cluster / (role + ".json")
            workload = json.loads(path.read_text())
            workload["spec"]["replicas"] = 0
            workload["status"] = {"observedGeneration": workload["metadata"]["generation"]}
            path.write_text(json.dumps(workload))
        self.env["FAKE_EXPECT_RESUME"] = "true"
        result = self.run_release(H5_SHA, H5_DIGEST, run=101)
        self.assertEqual(result.returncode, 0, "\n".join(path.read_text() for path in self.state.glob("verify.*")))
        receipt = json.loads(result.stdout)
        self.assertEqual((receipt["lastApplied"], receipt["previousQueueCode"]), (52, "TEST_QUEUE_RESET_SCOPE_INVALID"))

    def assert_maintenance_stops_before_record(self, stage):
        self.prepare_membership_maintenance()
        result = self.run_release(H5_SHA, H5_DIGEST, run=101)
        self.assertNotEqual(result.returncode, 0)
        receipt = json.loads(result.stdout)
        self.assertEqual((receipt["status"], receipt["stage"]), ("failed", stage))
        self.assertFalse((self.state / "last-release.json").exists())
        self.assertFalse((self.state / "maintenance-pending.json").exists())
        self.assertEqual(json.loads((self.state / "first-release.json").read_text())["sha"], BASE_SHA)

    def test_incomplete_ledger_cannot_advance_the_baseline(self):
        self.env["FAKE_LAST_APPLIED"] = "29"
        self.assert_maintenance_stops_before_record("verify")

    def test_failed_public_check_cannot_advance_the_baseline(self):
        self.env["FAKE_EMPTY_H5"] = "after"
        self.assert_maintenance_stops_before_record("public-smoke")
        self.assertTrue(self.updates.exists())

    def test_unreachable_public_entry_stops_before_the_maintenance_window(self):
        self.env["FAKE_EMPTY_H5"] = "before"
        self.assert_maintenance_stops_before_record("gateway-preflight")
        self.assertFalse(self.updates.exists())

    def test_next_compatible_fix_reconciles_an_old_draft_only_if_the_live_roles_match(self):
        self.prepare_membership_maintenance()
        start = self.run_release(H5_SHA, H5_DIGEST, run=101)
        self.assertEqual(start.returncode, 0, start.stdout)
        last = self.state / "last-release.json"
        pending = self.state / "maintenance-pending.json"
        last.rename(pending)  # State written by the previous protected control.
        fixture = Path(self.env["FAKE_RELEASE_FIXTURE"])
        plans = json.loads(fixture.read_text())
        plans[ADMIN_SHA]["plan"]["baseRevision"] = BASE_SHA
        fixture.write_text(json.dumps(plans))
        self.assertNotEqual(self.run_release(ADMIN_SHA, ADMIN_DIGEST).returncode, 0)
        self.assertTrue(pending.exists())
        self.assertFalse(last.exists())
        plans[ADMIN_SHA]["plan"]["baseRevision"] = H5_SHA
        fixture.write_text(json.dumps(plans))
        drifted = self.cluster / "api.json"
        original = drifted.read_bytes()
        drifted.write_text(json.dumps({**json.loads(original), "status": {}}))
        self.assertNotEqual(self.run_release(ADMIN_SHA, ADMIN_DIGEST).returncode, 0)
        self.assertTrue(pending.exists())
        self.assertFalse(last.exists())
        drifted.write_bytes(original)
        self.release(ADMIN_SHA, ADMIN_DIGEST)
        self.assertFalse(pending.exists())
        self.assertEqual(json.loads(last.read_text())["sha"], ADMIN_SHA)

    def test_legacy_h5_only_release_preserves_every_database_deployment(self):
        self.initial_record(legacy=True)
        before = self.snapshot()

        self.release(H5_SHA, H5_DIGEST)

        after = self.snapshot()
        for role in ROLES[:-1]:
            with self.subTest(unselected_role=role):
                self.assertEqual(after[role], before[role], f"H5-only release changed {role} Deployment")
        self.assertNotEqual(after["h5"], before["h5"])
        with self.subTest(private_state="legacy record expands to per-role digests"):
            self.assert_state_digests(H5_SHA, H5_DIGEST, {role: H5_DIGEST if role == "h5" else BASE_DIGEST for role in ROLES})
        with self.subTest(actual_updates="only H5"):
            self.assertEqual([json.loads(line)["role"] for line in self.updates.read_text().splitlines()], ["h5"])

    def test_timing_metadata_failure_does_not_prevent_recording_the_deployed_image(self):
        self.initial_record(legacy=True)
        jq = Path(self.env["PATH"].split(os.pathsep, 1)[0]) / "jq"
        real_jq = shutil.which("jq")
        jq.write_text(
            f"#!{sys.executable}\n"
            "import os, sys\n"
            "if any('finishedAt:' in arg for arg in sys.argv[1:]): sys.exit(3)\n"
            f"os.execv({real_jq!r}, [{real_jq!r}, *sys.argv[1:]])\n"
        )
        jq.chmod(0o755)

        result = self.run_release(H5_SHA, H5_DIGEST)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(json.loads(result.stdout)["status"], "deployed")
        self.assertNotIn("deployment", json.loads(result.stdout))
        self.assert_state_digests(H5_SHA, H5_DIGEST, {role: H5_DIGEST if role == "h5" else BASE_DIGEST for role in ROLES})

    def test_admin_after_h5_accepts_mixed_baseline_and_does_not_roll_h5_source(self):
        self.initial_record(legacy=False)
        original = self.snapshot()
        self.release(H5_SHA, H5_DIGEST)
        after_h5 = self.snapshot()

        self.release(ADMIN_SHA, ADMIN_DIGEST)

        after_admin = self.snapshot()
        for role in ("worker", "scheduler", "api"):
            with self.subTest(unselected_role=role):
                self.assertEqual(after_admin[role], original[role], f"selective releases changed {role} Deployment")
        with self.subTest(unselected_role="h5 during Admin-only release"):
            self.assertEqual(after_admin["h5"], after_h5["h5"], "H5 source presence must not select an H5 rollout")
        self.assertNotEqual(after_admin["admin"], after_h5["admin"])
        with self.subTest(private_state="mixed baseline survives next release"):
            self.assert_state_digests(ADMIN_SHA, ADMIN_DIGEST,
                                     {**{role: BASE_DIGEST for role in ROLES}, "h5": H5_DIGEST, "admin": ADMIN_DIGEST})
        with self.subTest(actual_updates="H5 then Admin only"):
            self.assertEqual([json.loads(line)["role"] for line in self.updates.read_text().splitlines()], ["h5", "admin"])

    def test_drifted_unselected_role_rejects_before_update_and_preserves_success_record(self):
        self.initial_record(legacy=False)
        first_record = (self.state / "first-release.json").read_bytes()
        last_release = self.state / "last-release.json"
        last_release.write_bytes(first_record)
        worker_path = self.cluster / "worker.json"
        worker = json.loads(worker_path.read_text())
        worker["spec"]["template"]["spec"]["containers"][0]["image"] = f"{REPOSITORY}@{ADMIN_DIGEST}"
        worker_path.write_text(json.dumps(worker, sort_keys=True) + "\n")
        before = self.snapshot()

        result = self.run_release(H5_SHA, H5_DIGEST)

        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(json.loads(result.stdout), {"version": 1, "sha": H5_SHA, "status": "failed", "stage": "baseline"})
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(self.updates.exists(), "baseline drift must fail before any Deployment update")
        self.assertEqual(last_release.read_bytes(), first_record)
        self.assertEqual((self.state / "first-release.json").read_bytes(), first_record)

    def test_invalid_plan_selection_rejects_without_updates_or_a_success_record(self):
        self.initial_record(legacy=True)
        first_record = (self.state / "first-release.json").read_bytes()
        before = self.snapshot()
        fixture_path = Path(self.env["FAKE_RELEASE_FIXTURE"])
        fixture = json.loads(fixture_path.read_text())

        for services in ([], ["h5", "h5"], ["api"], ["migrate"]):
            with self.subTest(services=services):
                fixture[H5_SHA]["plan"]["services"] = services
                fixture_path.write_text(json.dumps(fixture))

                result = self.run_release(H5_SHA, H5_DIGEST)

                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(json.loads(result.stdout),
                                 {"version": 1, "sha": H5_SHA, "status": "failed", "stage": "baseline"})
                self.assertEqual(self.snapshot(), before)
                self.assertFalse(self.updates.exists(), "invalid selection must fail before any Deployment update")
                self.assertFalse((self.state / "last-release.json").exists())
                self.assertEqual((self.state / "first-release.json").read_bytes(), first_record)

    def test_credential_failure_stops_before_build_and_preserves_deployments_and_records(self):
        self.initial_record(legacy=False)
        first_record = (self.state / "first-release.json").read_bytes()
        before = self.snapshot()
        self.env["FAKE_RELEASE_CREDENTIAL_FAILURE"] = "true"

        result = self.run_release(H5_SHA, H5_DIGEST)

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), {"version": 1, "sha": H5_SHA, "status": "failed",
                         "stage": "credentials", "reason": "CREDENTIAL_TOKEN_ISSUE_FAILED"})
        self.assertEqual(self.snapshot(), before)
        self.assertFalse(self.updates.exists())
        self.assertFalse((self.state / "last-release.json").exists())
        self.assertEqual((self.state / "first-release.json").read_bytes(), first_record)


if __name__ == "__main__":
    unittest.main()
