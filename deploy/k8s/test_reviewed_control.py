"""Exercise the protected archive handoff with local Git and a fixture Actions API."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

WRAPPER = Path(__file__).with_name("run-reviewed-control.sh")
CANDIDATE = "a" * 40
RUN = "721"

CURL = r'''
import json, os, sys
from pathlib import Path
fixture = Path(os.environ["REVIEWED_API_FIXTURE"])
data = json.loads(fixture.read_text())
url = sys.argv[-1]
if url.endswith("/git/ref/heads/main"):
    print(json.dumps({"ref": "refs/heads/main", "object": {"type": "commit", "sha": data["tip"]}}))
elif url.endswith("/git/commits/" + data["run"]["head_sha"]):
    print(json.dumps({"sha": data["run"]["head_sha"], "tree": {"sha": data["tree"]}}))
elif url.endswith("/721"):
    print(json.dumps(data["run"]))
elif url.endswith("/721/attempts/1/jobs?per_page=50"):
    lag = fixture.parent / "lag-once"
    if lag.exists():
        lag.unlink()
        print('{"total_count":0,"jobs":[]}')
    else:
        print(json.dumps(data["jobs"]))
else:
    sys.exit(2)
'''

class ReviewedControlTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("remote", "add", "origin", str(self.repo))
        script = self.repo / "deploy/k8s/verify-from-ecs.sh"
        script.parent.mkdir(parents=True)
        script.write_text("""#!/usr/bin/env bash
set -eu
printf '%s' "$1" >"$REVIEWED_CALL"
printf '{"version":1,"sha":"%s","status":"deployed","digest":"%s"}\\n' "${1%%.*}" "$FIXTURE_DIGEST"
""")
        smoke = self.repo / "scripts/release/smoke.mjs"
        smoke.parent.mkdir(parents=True)
        smoke.write_text("export {}")
        self.git("add", ".")
        self.git("-c", "commit.gpgsign=false", "commit", "-qm", "reviewed control")
        self.control = self.git("rev-parse", "HEAD")
        self.call = self.root / "actual-call"
        self.bin = self.root / "bin"
        self.bin.mkdir()
        curl = self.bin / "curl"
        curl.write_text("#!" + sys.executable + "\n" + CURL)
        curl.chmod(0o755)
        sleep = self.bin / "sleep"
        sleep.write_text("#!/bin/sh\nexit 0\n")
        sleep.chmod(0o755)
        self.run_info = {"id": int(RUN), "status": "in_progress", "head_branch": "main",
                         "event": "workflow_run", "workflow_id": 419017189,
                         "path": ".github/workflows/test-server-release.yml", "repository": {"id": 1415659399},
                         "head_repository": {"id": 1415659399}, "head_sha": self.control, "run_attempt": 1,
                         "display_title": "测试环境更新 · " + CANDIDATE + " · CI 12"}
        self.job = {"run_id": int(RUN), "run_attempt": 1, "head_sha": self.control, "status": "in_progress",
                    "name": "部署到测试 K8S 集群",
                    "steps": [{"name": "发布候选 · " + CANDIDATE, "conclusion": "success"},
                              {"name": "发布服务 · server", "conclusion": "success"},
                              {"name": "核对待发布的测试提交", "conclusion": "success"},
                              {"name": "执行部署并核对测试 K8S 集群回执", "status": "in_progress"}]}
        self.digest = "sha256:" + "b" * 64

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], text=True).strip()

    def invoke(self):
        fixture = self.root / "api.json"
        fixture.write_text(json.dumps({"run": self.run_info, "jobs": {"total_count": 1, "jobs": [self.job]}}))
        env = {**os.environ, "PATH": str(self.bin) + os.pathsep + os.environ["PATH"],
               "REVIEWED_API_FIXTURE": str(fixture), "REVIEWED_CALL": str(self.call), "FIXTURE_DIGEST": self.digest,
               "HUAHUO_TEST_SOURCE_CHECKOUT": str(self.repo), "HUAHUO_TEST_ACK_STATE_DIR": str(self.root / "state")}
        return subprocess.run(["bash", str(WRAPPER), CANDIDATE + "." + RUN, "--rollout"],
                              env=env, capture_output=True, text=True, timeout=10)

    def test_executes_only_the_archived_control_and_binds_the_receipt_to_the_run(self):
        (self.repo / "deploy/k8s/verify-from-ecs.sh").write_text("exit 90\n")
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.call.read_text(), CANDIDATE)
        self.assertEqual(json.loads(result.stdout), {"version": 1, "sha": CANDIDATE, "status": "deployed",
                         "digest": self.digest, "controlSha": self.control, "runId": RUN})

    def test_production_requires_the_active_approved_job_and_exact_main(self):
        self.run_info.update(workflow_id=419300434, path=".github/workflows/main-release-readiness.yml")
        self.job.update(name="部署到正式 K8S 集群", steps=[
            {"name": "核对正式环境身份和主线提交", "conclusion": "success"},
            {"name": "执行部署并核对正式 K8S 集群回执", "status": "in_progress"},
        ])
        wrapper = self.root / "production.sh"
        script = WRAPPER.with_name("run-production-control.sh").read_text()
        wrapper.write_text(script.replace("/opt/huahuo-server", str(self.repo))
                           .replace("/var/lib/huahuo-production-ack", str(self.root)))
        fixture = self.root / "api.json"
        env = {**os.environ, "PATH": str(self.bin) + os.pathsep + os.environ["PATH"],
               "REVIEWED_API_FIXTURE": str(fixture), "REVIEWED_CALL": str(self.call), "FIXTURE_DIGEST": self.digest}

        tree = self.git("rev-parse", "HEAD^{tree}")

        def invoke(tip=self.control, expected_tree=tree):
            fixture.write_text(json.dumps({"run": self.run_info, "jobs": {"total_count": 1, "jobs": [self.job]},
                                           "tip": tip, "tree": expected_tree}))
            return subprocess.run(["bash", str(wrapper), self.control + "." + RUN],
                                  env=env, capture_output=True, text=True, timeout=10)

        self.assertNotEqual(invoke().returncode, 0)
        env["HUAHUO_PRODUCTION_BOOTSTRAP_SHA"] = self.control
        self.job["steps"][1]["status"] = "queued"
        self.assertNotEqual(invoke().returncode, 0)
        self.assertFalse(self.call.exists())
        self.job["steps"][1]["status"] = "in_progress"
        self.assertNotEqual(invoke(tip="a" * 40).returncode, 0)
        self.assertNotEqual(invoke(expected_tree="b" * 40).returncode, 0)
        self.assertFalse(self.call.exists())
        self.git("remote", "set-url", "origin", str(self.root / "unreachable"))
        result = invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.call.read_text(), self.control)
        self.assertEqual(json.loads(result.stdout)["runId"], RUN)

    def test_main_advancing_before_the_command_is_received_stops_before_execution(self):
        self.git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "new main")
        result = self.invoke()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["stage"], "source")
        self.assertFalse(self.call.exists())

    def test_waits_for_the_exact_active_step_when_github_metadata_lags(self):
        (self.root / "lag-once").touch()
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.call.read_text(), CANDIDATE)

    def test_another_candidate_or_attempt_cannot_receive_the_command(self):
        self.job["run_attempt"] = 2
        self.assertNotEqual(self.invoke().returncode, 0)
        self.job["run_attempt"] = 1
        self.job["steps"][0]["name"] = "发布候选 · " + "d" * 40
        self.assertNotEqual(self.invoke().returncode, 0)
        self.assertFalse(self.call.exists())

    def test_only_the_maintenance_title_for_the_exact_candidate_keeps_the_owner_window(self):
        self.run_info.update(event="workflow_dispatch", display_title="Test ACK maintenance " + CANDIDATE)
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.call.read_text(), CANDIDATE + "." + RUN)
        self.run_info["display_title"] = "Test ACK maintenance " + "c" * 40
        self.assertNotEqual(self.invoke().returncode, 0)

if __name__ == "__main__":
    unittest.main()
