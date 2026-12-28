"""Verify committed build contexts and OCI digest results without Docker or ACR."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("build-and-push.sh").resolve()
REPOSITORY = "huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server"
DIGEST = "sha256:" + "b" * 64
NODE_IMAGE = REPOSITORY.rsplit("/", 1)[0] + "/node@" + DIGEST
FAKE_DOCKER = r'''#!/usr/bin/env python3
import json, os, sys, tarfile
from pathlib import Path

args = sys.argv[1:]
if args[:2] != ["buildx", "build"]:
    sys.exit("unexpected Docker invocation")
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
    names = sorted(member.name for member in archive if member.isfile())
metadata = Path(args[args.index("--metadata-file") + 1])
metadata.write_text(json.dumps({"containerimage.digest": os.environ["TEST_BUILD_DIGEST"]}))
with Path(os.environ["TEST_DOCKER_CALLS"]).open("a") as calls:
    calls.write(json.dumps({"args": args, "files": names}) + "\n")
print("fake build output")
'''


class BuildAndPush(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        self.checkout = root / "checkout"
        self.checkout.mkdir()
        self.calls = root / "docker-calls.jsonl"
        binaries = root / "bin"
        binaries.mkdir()
        docker = binaries / "docker"
        docker.write_text(FAKE_DOCKER)
        docker.chmod(0o755)
        self.env = {
            **os.environ,
            "PATH": str(binaries) + os.pathsep + os.environ["PATH"],
            "HUAHUO_TEST_ACK_NODE_IMAGE": NODE_IMAGE,
            "TEST_DOCKER_CALLS": str(self.calls),
            "TEST_BUILD_DIGEST": DIGEST,
        }
        self.git("init", "--quiet")
        (self.checkout / "Dockerfile").write_text("server image fixture\n")
        source = self.checkout / "src"
        source.mkdir()
        (source / "worker.ts").write_text("worker source fixture\n")
        self.git("add", "--force", ".")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
                 "-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixtures")
        (source / "uncommitted-file").write_text("must not enter the image context\n")
        self.sha = self.git("rev-parse", "HEAD").stdout.strip()

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.checkout, check=True, capture_output=True, text=True)

    def build(self, *options):
        return subprocess.run(["bash", str(SCRIPT), self.sha, REPOSITORY, *options],
                              cwd=self.checkout, env=self.env, capture_output=True, text=True, timeout=15)

    def docker_calls(self):
        return [json.loads(line) for line in self.calls.read_text().splitlines()] if self.calls.exists() else []

    def test_builds_committed_root_context_and_returns_digest(self):
        result = self.build("linux/amd64")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f"{REPOSITORY}@{DIGEST}\n")
        (build,) = self.docker_calls()
        self.assertEqual(build["files"], ["Dockerfile", "src/worker.ts"])
        self.assertIn(f"{REPOSITORY}:{self.sha}", build["args"])
        self.assertIn(f"NODE_IMAGE={NODE_IMAGE}", build["args"])
        self.assertNotIn("--target", build["args"])

    def test_rejects_unsupported_platform_and_extra_arguments_before_build(self):
        for options in (("linux/386",), ("linux/arm64", "extra")):
            with self.subTest(options=options):
                self.assertNotEqual(self.build(*options).returncode, 0)
        self.assertEqual(self.docker_calls(), [])


if __name__ == "__main__":
    unittest.main()
