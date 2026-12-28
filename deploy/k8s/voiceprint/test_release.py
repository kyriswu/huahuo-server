"""Offline release and bootstrap exercises; never read cloud config or credentials."""

import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

SCRIPTS = Path(__file__).resolve().parent
SHA = "a" * 40
DIGEST = "sha256:" + "d" * 64
REPO = "huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server"

STUB = r'''#!/usr/bin/env python3
import fcntl, json, os, pathlib, sys
tool=pathlib.Path(sys.argv[0]).name
args=sys.argv[1:]
base=pathlib.Path(os.environ["FAKE_ROOT"])
scenario=os.getenv("SCENARIO")
sha="a"*40
digest="sha256:"+"d"*64
repo=os.environ["HUAHUO_TEST_ACR_REPOSITORY"]
pool="np-stable"
def record(line):
    with (base/"calls").open("a") as f: print(line,file=f)
if tool=="git":
    args=args[2:]
    if args[0]=="remote": print("git@github.com:kyriswu/huahuo-server.git")
    elif args[0]=="ls-remote": print(("b"*40 if scenario=="moved" else sha)+"\trefs/heads/test")
    elif args[0]=="rev-parse": print("b"*40 if args[-1].endswith("^1") else sha)
    elif args[:2]==["show","-s"]: print("b"*40+" "+"c"*40)
    elif args[0]=="diff": sys.stdout.buffer.write(b"A\0services/voiceprint/app.py\0")
    elif args[0]=="show": print("ARG VOICEPRINT_BUILD_SOURCE=official" if scenario=="beijing" else "FROM python:3.12")
    elif args[0] not in ("fetch","archive"): sys.exit(1)
elif tool=="flock":
    fcntl.flock(int(args[-1]), fcntl.LOCK_EX | fcntl.LOCK_NB)
elif tool=="docker":
    if "build" in args:
        if scenario=="shared-lock":
            with (base/"server.lock").open() as probe:
                try: fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError: pass
                else: sys.exit("shared Server release lock was released")
        sys.stdin.buffer.read()
        assert repo+":voiceprint-"+sha in args
        assert ("VOICEPRINT_BUILD_SOURCE=beijing" in args) == (scenario=="beijing")
        if scenario=="pip":
            print("#12 [runtime 3/5] RUN python -m pip install -r requirements.txt", file=sys.stderr)
            print("#12 ERROR: process did not complete successfully: exit code: 1", file=sys.stderr)
            sys.exit(1)
        pathlib.Path(args[args.index("--metadata-file")+1]).write_text(json.dumps({"containerimage.digest":digest})); record("build")
    elif "imagetools" in args: print("Name: image\nMediaType: manifest\nDigest: "+("sha256:"+ "0"*64 if scenario=="bad_digest" else digest))
    else: sys.exit(1)
elif tool=="kubectl":
    if args[0].startswith("--kubeconfig="):
        assert args[1]=="--context=huahuo-server-test" and args[2]=="config"
        print("https://fixed-test.invalid");sys.exit()
    assert args[:2]==["--context=ack-test","--namespace=ns-applications"]
    args=args[2:]
    if args[:2]==["auth","can-i"]:
        assert args[2] in ("get","list","patch") and "secret" not in args[3]
        sys.exit(int(scenario=="denied" and args[2]=="patch"))
    elif args[0]=="config": print("https://fixed-test.invalid")
    elif args[:2]==["get","serviceaccount"]: pass
    elif args[:2]==["get","--raw"]:
        assert args[2]=="/apis/metrics.k8s.io/v1beta1"
        if scenario=="missing_metrics": sys.exit(1)
        print("{}")
    elif args[:2]==["get","horizontalpodautoscaler"]:
        if scenario=="missing_hpa": sys.exit(1)
        print(json.dumps({"spec":{"minReplicas":1,"maxReplicas":3,"scaleTargetRef":{
            "apiVersion":"apps/v1","kind":"Deployment","name":"huahuo-voiceprint"}}}))
    elif args[:3]==["patch","deployment","huahuo-voiceprint"]:
        assert scenario=="dormant" and json.loads(args[args.index("--patch")+1])=={"spec":{"replicas":1}}
        (base/"activated").touch()
        record("activate-dormant")
    elif args[:2]==["get","pods"]:
        print(json.dumps({"items":[{"metadata":{},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]},"spec":{"nodeName":"business-01"}}]}))
    elif args[:2]==["get","node"]:
        print(json.dumps({"spec":{},"status":{"conditions":[{"type":"Ready","status":"True"}]},"metadata":{"labels":{"alibabacloud.com/nodepool-id":pool,"kubernetes.io/arch":"arm64","kubernetes.io/os":"linux"}}}))
    elif args[:2]==["get","deployment"]:
        if args[2]=="funasr-cpu": print("np-demand");sys.exit()
        if args[2] in ("huahuo-api","huahuo-worker"):
            spec={"containers":[{"name":args[2][7:],"image":repo+"@"+digest}]}
        elif args[2]=="huahuo-voiceprint":
            spec={"containers":[{"name":"voiceprint","image":repo+"@"+digest,"startupProbe":{"exec":{"command":["/v1/embeddings 401"]}}}],"nodeSelector":{"alibabacloud.com/nodepool-id":pool,"kubernetes.io/arch":"amd64" if scenario=="wrong_arch" else "arm64"}}
        else: sys.exit(1)
        replicas = 1
        if args[2]=="huahuo-voiceprint":
            if scenario=="dormant" and not (base/"activated").exists(): replicas = 0
            elif scenario=="autoscaled": replicas = 3
        metadata={"generation":5}
        if args[2]=="huahuo-voiceprint" and scenario in ("autoscaled","dormant") and not (base/"unowned").exists():
            metadata["annotations"]={"kubectl.kubernetes.io/last-applied-configuration":json.dumps({
                "apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"huahuo-voiceprint","namespace":"ns-applications"},
                "spec":{"replicas":replicas,"template":{"spec":spec}}
            })}
        print(json.dumps({"metadata":metadata,"status":{"observedGeneration":5,"replicas":replicas,"readyReplicas":replicas,
            "updatedReplicas":replicas,"availableReplicas":replicas},"spec":{"replicas":replicas,"template":{"spec":spec}}}))
    elif args[0]=="get" and "/huahuo-voiceprint" in args[1] and args[-2:]==["-o","name"]:
        if "--ignore-not-found" in args and not (base/args[1].split("/")[0]).exists(): sys.exit()
        if scenario=="missing": sys.exit(1)
        print(args[1])
    elif args[0]=="create":
        source=args[args.index("-f")+1]
        if source=="-":
            doc=json.load(sys.stdin)
            assert doc["metadata"]=={"name":"huahuo-voiceprint","namespace":"ns-applications"}
            assert len(doc["stringData"]["VOICEPRINT_API_TOKEN"])==64
            if (base/"secret").exists(): print("Error (AlreadyExists)",file=sys.stderr);sys.exit(1)
            (base/"secret").touch(); record("create-token")
        else:
            f=pathlib.Path(source)
            if f.stem=="Deployment": assert "  replicas: 0\n" in f.read_text()
            (base/f.stem).touch(); record("create-"+f.stem)
    elif args[:2]==["apply","set-last-applied"]:
        config=json.loads(pathlib.Path(args[args.index("-f")+1]).read_text())
        assert config["metadata"]["name"]=="huahuo-voiceprint" and "replicas" not in config["spec"]
        (base/"unowned").touch()
        record("handover-replicas")
    elif args[0]=="apply":
        f=pathlib.Path(args[args.index("-f")+1]);content=f.read_text()
        if f.stem=="rbac":
            assert "ClusterRole" not in content and "secrets" not in content and '"*"' not in content
            assert content.count("resourceNames: [huahuo-voiceprint]")==4
            assert "resources: [horizontalpodautoscalers]" in content
            assert content.count("verbs: [get, patch]")==3
        elif f.stem=="Deployment":
            assert repo+"@"+digest in content and "kubernetes.io/arch: arm64" in content and pool in content
            assert "  replicas:" not in content or "  replicas: 0\n" in content
            assert "maxSurge: 0" in content and "maxUnavailable: 1" in content
            assert 'cpu: "2"\n              memory: 512Mi' in content
            assert 'cpu: "3"\n              memory: 1Gi' in content
        elif f.stem=="HorizontalPodAutoscaler":
            assert "minReplicas: 1" in content and "maxReplicas: 3" in content
            assert "averageUtilization: 60" in content and "stabilizationWindowSeconds: 300" in content
        if "--dry-run=server" not in args: record("apply-"+f.stem)
    else: sys.exit(1)
else: sys.exit(1)
'''


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        stub = bin_dir / "stub"
        stub.write_text(STUB)
        stub.chmod(0o755)
        for tool in ("git", "kubectl", "docker", "flock", "curl"):
            (bin_dir / tool).symlink_to(stub)
        self.env = dict(os.environ, PATH=str(bin_dir) + os.pathsep + os.environ["PATH"],
                        FAKE_ROOT=str(self.root), HUAHUO_TEST_SOURCE_CHECKOUT=str(self.root),
                        HUAHUO_TEST_ACK_CONTEXT="ack-test", HUAHUO_TEST_BUILD_PLATFORM="linux/arm64", HUAHUO_TEST_ACR_REPOSITORY=REPO,
                        HUAHUO_TEST_ACK_STATE_DIR=str(self.root / "state"))

    def invoke(self, script, arg, scenario=""):
        return subprocess.run(["bash", str(SCRIPTS / script), arg], text=True, capture_output=True, timeout=25,
                              env=dict(self.env, SCENARIO=scenario))

    def assert_deployed(self, result, **extra):
        receipt = json.loads(result.stdout)
        deployment = receipt.pop("deployment")
        self.assertEqual(receipt, {"version": 1, "sha": SHA, "status": "deployed", "digest": DIGEST, **extra})
        self.assertEqual(deployment["services"], ["voiceprint"])
        self.assertLessEqual(deployment["startedAt"], deployment["finishedAt"])

    def test_success_and_retry(self):
        for _ in range(2):
            result = self.invoke("release-from-node01.sh", SHA)
            if result.returncode:
                self.fail((result.stderr, [path.read_text() for path in self.root.glob("state/voiceprint/verify.*")]))
            self.assert_deployed(result)
        self.assertEqual((self.root / "calls").read_text().splitlines(),
                         ["build"] + ["apply-NetworkPolicy","apply-Service","apply-Deployment"] * 2)

    def test_rollout_preserves_autoscaler_scale(self):
        self.assert_deployed(self.invoke("release-from-node01.sh", SHA, "autoscaled"))
        calls = (self.root / "calls").read_text().splitlines()
        self.assertLess(calls.index("handover-replicas"), calls.index("apply-Deployment"))
        self.assertNotIn("activate-dormant", calls)

    def test_rollout_seeds_dormant_workload(self):
        self.assert_deployed(self.invoke("release-from-node01.sh", SHA, "dormant"))
        calls = (self.root / "calls").read_text().splitlines()
        self.assertEqual(calls[-2:], ["apply-Deployment", "activate-dormant"])

    def test_rollout_requires_the_bootstrapped_hpa_and_resource_metrics(self):
        result = self.invoke("release-from-node01.sh", SHA, "missing_hpa")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("apply-Deployment", (self.root / "calls").read_text())
        result = self.invoke("bootstrap-from-node01.sh", "np-stable", "missing_metrics")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("resource metrics API", result.stderr)

    def test_refuses_wrong_sha_before_build(self):
        result = self.invoke("release-from-node01.sh", SHA, "moved")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), {"version":1,"sha":SHA,"status":"failed","stage":"preflight","digest":None})
        self.assertFalse((self.root / "calls").exists())

    def test_handoff_keeps_the_server_release_lock_while_building(self):
        result = subprocess.run([
            "bash", "-c", 'exec 9>"$FAKE_ROOT/server.lock"; flock -n 9 && exec bash "$1" "$2"',
            "server-handoff", str(SCRIPTS / "release-from-node01.sh"), SHA,
        ], env=dict(self.env, SCENARIO="shared-lock"), text=True, capture_output=True, timeout=25)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_deployed(result)

    def test_inspect_failure_has_no_confirmed_digest(self):
        result = self.invoke("release-from-node01.sh", SHA, "bad_digest")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), {"version":1,"sha":SHA,"status":"failed","stage":"build","digest":None,"reason":"digest"})

    def test_retry_recovers_prior_legacy_error_for_same_sha_and_still_builds(self):
        state=self.root/"state"/"voiceprint"
        state.mkdir(parents=True)
        legacy={"version":1,"sha":SHA,"status":"failed","stage":"build","digest":None}
        (state/f"verify.{SHA}.abcdef").write_text('#5 [model 3/3] RUN python /tmp/model_lock.py /opt/model.onnx\n'
            '#5 ERROR: private output excluded from receipts\n'+json.dumps(legacy)+'\n')
        current=self.invoke("release-from-node01.sh", SHA, "pip")
        self.assertNotEqual(current.returncode,0)
        self.assertEqual(json.loads(current.stdout),dict(legacy,reason="pip",previousBuildSha=SHA,previousBuildReason="model"))
        retry=self.invoke("release-from-node01.sh", SHA, "beijing")
        self.assertEqual(retry.returncode,0,retry.stderr)
        self.assert_deployed(retry, previousBuildSha=SHA, previousBuildReason="pip")

    def test_first_parent_fallback_labels_the_actual_previous_build(self):
        state=self.root/"state"/"voiceprint"
        state.mkdir(parents=True)
        for sha in ("b"*40, "c"*40):
            legacy={"version":1,"sha":sha,"status":"failed","stage":"build","digest":None}
            (state/f"verify.{sha}.abcdef").write_text('#5 ERROR: failed to push image\n'+json.dumps(legacy)+'\n')
        retry=self.invoke("release-from-node01.sh", SHA, "beijing")
        self.assertEqual(retry.returncode,0,retry.stderr)
        self.assert_deployed(retry, previousBuildSha="b"*40, previousBuildReason="acr-push")

    def test_read_only_build_classification_requires_a_failed_step(self):
        name=f"verify.{SHA}.abcdef"
        path=self.root/name
        for log,expected in [
            ("#12 [runtime 1/3] RUN apt-get update\n#12 ERROR: exit code: 100","apt"),
            ("#2 [internal] load metadata for docker.io/library/python:3.12-slim\n#2 ERROR: timeout","python-base"),
            ("ERROR: failed to solve: failed to push private-registry/redacted","acr-push"),
            ("#2 [internal] load metadata for docker.io/library/python:3.12\n#2 DONE\n#3 ERROR: timeout","other"),
            ("#2 [model 1/2] RUN python model_lock.py x\n#2 ERROR: context canceled","other"),
        ]:
            path.write_text(log)
            args=["python3","-I",str(SCRIPTS/"classify-build.py"),"current",str(self.root),SHA,name]
            self.assertEqual(subprocess.check_output(args,text=True).strip(),expected)
            self.assertEqual(path.read_text(),log)
        path.write_text('{"version":1,"sha":"wrong","status":"failed","stage":"build","digest":null}\n')
        self.assertEqual(subprocess.check_output(["python3","-I",str(SCRIPTS/"classify-build.py"),"previous",str(self.root),SHA],text=True).strip(),"none")

    def test_build_survives_denied_cluster_or_placement(self):
        for scenario, stage in (("denied","authorization"),("missing","authorization"),("wrong_arch","preflight")):
            result = self.invoke("release-from-node01.sh", SHA, scenario)
            self.assertNotEqual(result.returncode, 0, scenario)
            expected = {"version":1,"sha":SHA,"status":"failed","stage":stage,"digest":DIGEST}
            self.assertEqual(json.loads(result.stdout), expected)
            self.assertTrue(any(json.dumps(expected,separators=(",",":")) in log.read_text()
                                for log in self.root.glob("state/voiceprint/verify.*")))
            self.assertEqual((self.root / "calls").read_text().splitlines(), ["build"])
        self.assertEqual(self.invoke("release-from-node01.sh", SHA).returncode,0)
        self.assertEqual((self.root / "calls").read_text().splitlines().count("build"),1)

    def test_bootstrap_creates_dormant_objects_and_preserves_token(self):
        for _ in range(2):
            result = self.invoke("bootstrap-from-node01.sh", "np-stable")
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "calls").read_text().splitlines(),
                         ["create-token","create-NetworkPolicy","create-Service","create-Deployment","apply-rbac",
                          "apply-HorizontalPodAutoscaler","apply-rbac","apply-HorizontalPodAutoscaler"])

    def test_startup_probe_requires_a_ready_model_and_401(self):
        template = (SCRIPTS / "k8s.yaml").read_text()
        code = textwrap.dedent(template.split("                - |\n",1)[1].split("            timeoutSeconds:",1)[0])
        ready = {"status":"ready","dimension":192,"modelId":"test"}
        for is_ready, status, expected in ((True,401,0),(True,200,1),(False,401,1),(True,403,1)):
            def answer(request, timeout):
                if isinstance(request,str):
                    return io.BytesIO(json.dumps(ready if is_ready else {"status":"loading"}).encode())
                if status==200: return io.BytesIO(b"{}")
                raise HTTPError(request.full_url,status,"denied",None,io.BytesIO(b'{"code":"unauthorized"}'))
            with self.subTest(is_ready=is_ready,status=status), patch("urllib.request.urlopen",side_effect=answer):
                with self.assertRaises(SystemExit) as outcome: exec(code,{})
                self.assertEqual(outcome.exception.code,expected)


if __name__=="__main__":
    unittest.main()
