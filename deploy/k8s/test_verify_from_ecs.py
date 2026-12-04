"""Exercise the common Node01 entry point without a cluster or registry."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SHA = "a" * 40
DIGEST = "sha256:" + "b" * 64
REPOSITORY = "registry.example/huahuo/server"
ORCHESTRATOR = Path(__file__).with_name("verify-from-ecs.sh")
COMMAND = """#!/bin/sh
case "${0##*/}" in
  flock) exit 0 ;;
  git)
    case "$3" in
      fetch) exit 0 ;;
      rev-parse) printf '%s\\n' "$TEST_SHA" ;;
      remote) printf '%s\\n' 'git@github.com:kyriswu/huahuo-server.git' ;;
      *) exit 1 ;;
    esac
    ;;
  curl) cat "$TEST_CI_RESPONSE" ;;
  *) printf 'Unexpected request through %s\\n' "$0" >&2; exit 1 ;;
esac
"""
VERIFIER = """import json, os, sys
from pathlib import Path
args = sys.argv[1:]
with open(os.environ['TEST_CALLS'], 'a') as log:
    log.write(json.dumps(args) + '\\n')
if os.environ['TEST_FAILURE'] == 'authorization' and '--preflight-only' in args:
    Path(args[args.index('--failure-report')+1]).write_text('{"stage":"authorization"}')
    sys.exit(1)
if os.environ['TEST_FAILURE'] == 'rollout' and '--rollout-existing' in args:
    Path(args[args.index('--failure-report')+1]).write_text('{"stage":"rollout"}')
    sys.exit(1)
"""


class CommonNode01EntryTest(unittest.TestCase):
    def invoke(self, failure=""):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            commands = root / "bin"
            commands.mkdir()
            for name in ("curl", "git", "flock", "kubectl", "docker"):
                command = commands / name
                command.write_text(COMMAND)
                command.chmod(0o700)
            local_entry = root / ORCHESTRATOR.name
            shutil.copyfile(ORCHESTRATOR, local_entry)
            (root / "test-release-scope.py").write_text("print('audio-extractor')\n")
            (root / "verify-candidate.py").write_text(VERIFIER)
            (root / "build-and-push.sh").write_text(
                'test "$#" = 4 && test "$1" = "$TEST_SHA" && test "$3" = linux/arm64 && '
                'test "$4" = audio-extractor || exit 1\n'
                'printf \'["build"]\\n\' >>"$TEST_CALLS"\n'
                'printf "%s@%s\\n" "$2" "$TEST_DIGEST"\n'
            )
            ci_response = root / "ci.json"
            ci_response.write_text(json.dumps({"total_count": 1, "workflow_runs": [{
                "id": 42, "path": ".github/workflows/audio-extractor-ci.yml", "head_sha": SHA,
                "head_branch": "test", "event": "push", "status": "completed",
                "conclusion": "failure" if failure == "ci" else "success",
                "head_repository": {"full_name": "kyriswu/huahuo-server"},
            }]}))
            state, calls = root / "state", root / "calls.jsonl"
            env = dict(os.environ, PATH=f"{commands}:{os.environ['PATH']}", TEST_SHA=SHA, TEST_DIGEST=DIGEST,
                       TEST_CI_RESPONSE=str(ci_response), TEST_CALLS=str(calls), TEST_FAILURE=failure,
                       HUAHUO_TEST_ACK_STATE_DIR=str(state), HUAHUO_TEST_SOURCE_CHECKOUT=str(root),
                       HUAHUO_TEST_ACR_REPOSITORY=REPOSITORY, HUAHUO_TEST_ACK_CONTEXT="test",
                       HUAHUO_TEST_BUILD_PLATFORM="linux/arm64", HUAHUO_TEST_ACK_BOOTSTRAP_EMPTY_DB="false")
            result = subprocess.run(["bash", str(local_entry), SHA, "--rollout"],
                                    capture_output=True, text=True, env=env, timeout=10)
            logs = "".join(path.read_text() for path in state.glob("verify.*"))
            self.assertTrue(result.stdout, result.stderr + logs)
            record = state / "audio-extractor/last-release.json"
            self.assertFalse((state / "last-release.json").exists())
            calls = [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []
            return result.returncode, json.loads(result.stdout), calls, json.loads(record.read_text()) if record.exists() else None

    def test_audio_preflight_build_and_rollout_use_shared_entry(self):
        code, receipt, calls, record = self.invoke()
        self.assertEqual(code, 0)
        self.assertEqual(receipt, dict(version=1, lane="audio-extractor", sha=SHA, status="deployed", digest=DIGEST))
        self.assertEqual(record, receipt)
        preflight, build, rollout = calls
        self.assertIn("--preflight-only", preflight)
        self.assertEqual(build, ["build"])
        self.assertIn("--rollout-existing", rollout)
        self.assertEqual(rollout[rollout.index("--image") + 1], f"{REPOSITORY}@{DIGEST}")
        self.assertEqual(rollout[rollout.index("--expected-test-sha") + 1], SHA)
        self.assertNotIn("--expected-database", rollout)

    def test_failed_ci_or_missing_permission_stops_before_build(self):
        for failure in ("ci", "authorization"):
            with self.subTest(failure=failure):
                code, receipt, calls, record = self.invoke(failure)
                self.assertNotEqual(code, 0)
                self.assertEqual(receipt["stage"], "preflight" if failure == "ci" else failure)
                self.assertIsNone(receipt["digest"])
                self.assertNotIn(["build"], calls)
                self.assertIsNone(record)

    def test_failed_rollout_reports_digest_without_recording_success(self):
        code, receipt, _, record = self.invoke("rollout")
        self.assertNotEqual(code, 0)
        self.assertEqual(receipt["stage"], "rollout")
        self.assertEqual(receipt["digest"], DIGEST)
        self.assertIsNone(record)


if __name__ == "__main__":
    unittest.main()
