"""Exercise the real host entry point with isolated process-boundary substitutes."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path


SHA = "a" * 40
BASE_SHA = "b" * 40
REPOSITORY = "registry.example/huahuo/server"
DIGEST = "sha256:" + "1" * 64
BASE_DIGEST = "sha256:" + "2" * 64
BASE_RECORD = {"version": 1, "sha": BASE_SHA, "status": "deployed", "digest": BASE_DIGEST}


class HostReleaseTests(unittest.TestCase):
    def setUp(self):
        for command in ("bash", "jq", "python3"):
            self.assertIsNotNone(shutil.which(command), f"required test dependency missing: {command}")
        temporary = tempfile.TemporaryDirectory(prefix="server-common-release-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.control = self.root / "control"
        self.source = self.root / "source"
        self.state = self.root / "state"
        self.bin = self.root / "bin"
        for directory in (self.control, self.source, self.state, self.bin):
            directory.mkdir()
        shutil.copyfile(Path(__file__).with_name("verify-from-ecs.sh"), self.control / "verify-from-ecs.sh")
        self.record = self.state / "last-release.json"
        self.record.write_text(json.dumps(BASE_RECORD) + "\n")
        self.original_record = self.record.read_bytes()
        self.arguments = self.root / "verify-arguments.json"
        self.requests = self.root / "requests.jsonl"
        self.env = {
            "PATH": str(self.bin) + os.pathsep + os.environ["PATH"],
            "HUAHUO_TEST_SOURCE_CHECKOUT": str(self.source),
            "HUAHUO_TEST_ACR_REPOSITORY": REPOSITORY,
            "HUAHUO_TEST_ACK_CONTEXT": "test-ack",
            "HUAHUO_TEST_ACK_STATE_DIR": str(self.state),
            "HUAHUO_TEST_ACK_EXPECTED_DB_HOST": "db.test.invalid",
            "HUAHUO_TEST_ACK_EXPECTED_DATABASE": "huahuo-test",
            "FIXTURE_ARGUMENTS": str(self.arguments),
            "FIXTURE_REQUESTS": str(self.requests),
            "FIXTURE_SHA": SHA,
            "FIXTURE_BASE_SHA": BASE_SHA,
            "FIXTURE_BASE_IMAGE": REPOSITORY + "@" + BASE_DIGEST,
            "FIXTURE_IMAGE": REPOSITORY + "@" + DIGEST,
        }
        (self.control / "build-and-push.sh").write_text('#!/usr/bin/env bash\nprintf "%s\\n" "$FIXTURE_IMAGE"\n')
        (self.control / "test-release-scope.py").write_text('print("server")\n')
        (self.control / "verify-candidate.py").write_text('''import json, os, sys
from pathlib import Path
arguments = sys.argv[1:]
Path(os.environ["FIXTURE_ARGUMENTS"]).write_text(json.dumps(arguments))
if os.environ.get("FIXTURE_VERIFY_FAILURE") == "true":
    Path(arguments[arguments.index("--failure-report") + 1]).write_text(json.dumps({
        "check": "h5/config", "reason": "INVALID_CONFIGURATION", "job": "huahuo-verify-h5-config-test"}))
    sys.exit(1)
''')
        self.executable("git", '''import json, os, sys
args = sys.argv[1:]
assert args[:2] == ["-C", os.environ["HUAHUO_TEST_SOURCE_CHECKOUT"]], args
args = args[2:]
if args[0] == "fetch":
    assert args == ["fetch", "--quiet", "--no-tags", "origin", "refs/heads/test"], args
elif args == ["rev-parse", "--verify", "FETCH_HEAD"]:
    print(os.environ["FIXTURE_SHA"])
elif args[0] == "cat-file":
    assert args[:2] == ["cat-file", "-e"], args
    assert args[2] in [os.environ[key] + ":src/entrypoints/h5.ts" for key in ("FIXTURE_SHA", "FIXTURE_BASE_SHA")], args
elif args == ["show", os.environ["FIXTURE_SHA"] + ":scripts/release/plan.json"]:
    print(json.dumps({"baseRevision": os.environ["FIXTURE_BASE_SHA"]}))
else:
    raise AssertionError(args)
''')
        self.executable("kubectl", '''import json, os, sys
args = sys.argv[1:]
assert args[:7] == ["--context", "test-ack", "--namespace", "ns-applications", "--request-timeout=8s", "get", "deployment"], args
assert args[7:] == ["huahuo-worker", "huahuo-scheduler", "huahuo-api", "huahuo-admin", "huahuo-h5", "-o", "json"], args
print(json.dumps({"items": [{"spec": {"template": {"spec": {"containers": [{"image": os.environ["FIXTURE_BASE_IMAGE"]}]}}}}
                             for _ in range(5)]}))
''')
        self.executable("curl", '''import json, os, sys
from pathlib import Path
args = sys.argv[1:]
url, = [arg for arg in args if arg.startswith("https://")]
with Path(os.environ["FIXTURE_REQUESTS"]).open("a") as stream:
    stream.write(json.dumps(url) + "\\n")
if url in ("https://test-api.hzkeyouxiang.cn/health/live", "https://test-api.hzkeyouxiang.cn/health/ready"):
    print(json.dumps({"success": True, "data": {"service": "api-server", "status": url.rsplit("/", 1)[1]}}))
elif url == "https://test-api.hzkeyouxiang.cn/api/v1/me/status":
    Path(args[args.index("-o") + 1]).write_text(json.dumps({"success": False, "error": {"code": "UNAUTHORIZED"}}))
    assert args[args.index("-w") + 1] == "%{http_code}", args
    print("401", end="")
elif url == "https://h5-test.hzkeyouxiang.cn/health/ready":
    if os.environ.get("FIXTURE_H5_SMOKE_FAILURE") == "true":
        sys.exit(22)
    print(json.dumps({"success": True, "data": {"service": "h5", "status": "ready"}}))
else:
    raise AssertionError(url)
''')
        # Python provides the same inherited-descriptor lock on macOS, where flock is absent.
        self.executable("flock", '''import fcntl, sys
assert sys.argv[1:] == ["-n", "9"], sys.argv
fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
''')
        self.executable("docker", 'raise AssertionError("the shared host release must not run a separate Docker H5 preflight")\n')

    def executable(self, name, source):
        path = self.bin / name
        path.write_text(f"#!{sys.executable}\n" + source)
        path.chmod(0o700)

    def run_release(self, **extra):
        before = int(time.time())
        completed = subprocess.run([shutil.which("bash"), str(self.control / "verify-from-ecs.sh"), SHA, "--rollout"],
                                   env={**self.env, **extra}, capture_output=True, text=True, timeout=20)
        after = int(time.time())
        lines = completed.stdout.splitlines()
        self.assertEqual(len(lines), 1, completed.stdout + completed.stderr)
        receipt = json.loads(lines[0])
        args = json.loads(self.arguments.read_text())
        self.assertEqual(args.count("--with-h5"), 1)
        self.assertEqual(args.count("--rollout-existing"), 1)
        self.assertEqual(args[args.index("--image") + 1], REPOSITORY + "@" + DIGEST)
        deadline = int(args[args.index("--rollout-deadline") + 1])
        self.assertLessEqual(before + 5100, deadline)
        self.assertGreaterEqual(after + 5100, deadline)
        self.assertFalse((self.control / "release-h5.py").exists())
        return completed, receipt

    def test_success_records_all_roles_as_one_release_after_common_smoke(self):
        completed, receipt = self.run_release()
        expected = {"version": 1, "sha": SHA, "status": "deployed", "digest": DIGEST}
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(receipt, expected)
        self.assertEqual(json.loads(self.record.read_text()), expected)
        self.assertFalse((self.state / "first-release.json").exists())
        requests = [json.loads(line) for line in self.requests.read_text().splitlines()]
        self.assertEqual(requests[-1], "https://h5-test.hzkeyouxiang.cn/health/ready")
        self.assertEqual(len(list(self.state.glob("*release*.json"))), 1)

    def test_h5_smoke_failure_preserves_the_previous_common_success_record(self):
        completed, receipt = self.run_release(FIXTURE_H5_SMOKE_FAILURE="true")
        self.assertNotEqual(completed.returncode, 0)
        self.assertEqual(receipt, {"version": 1, "sha": SHA, "status": "failed", "stage": "gateway-smoke"})
        self.assertEqual(self.record.read_bytes(), self.original_record)
        self.assertFalse((self.state / "first-release.json").exists())

    def test_h5_config_failure_uses_the_common_failure_receipt_without_success_record(self):
        completed, receipt = self.run_release(FIXTURE_VERIFY_FAILURE="true")
        self.assertNotEqual(completed.returncode, 0)
        self.assertEqual(receipt, {"version": 1, "sha": SHA, "status": "failed", "stage": "verify",
            "check": "h5/config", "reason": "INVALID_CONFIGURATION", "job": "huahuo-verify-h5-config-test"})
        self.assertEqual(self.record.read_bytes(), self.original_record)
        requests = [json.loads(line) for line in self.requests.read_text().splitlines()]
        self.assertFalse(any("h5-test" in url for url in requests))


if __name__ == "__main__":
    unittest.main()
