import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

COMPONENT = Path(__file__).resolve().parent / "manticore"

MANTICORE_CLIENTS = [
    {"podSelector": {"matchLabels": {"huahuo.io/manticore-client": "true"}}},
    {"podSelector": {"matchExpressions": [
        {"key": "app.kubernetes.io/name", "operator": "In", "values": ["huahuo-server", "huahuo-server-verifier"]},
        {"key": "app.kubernetes.io/component", "operator": "In", "values": ["api", "worker"]},
    ]}},
]

def render_bundle(environment, component=COMPONENT, image=None):
    lock = (component / "environments" / environment / "image.lock").read_text().strip()
    image = image or "example.invalid/huahuo/manticore@" + lock.split("@")[1]
    bundle = subprocess.run(
        [sys.executable, str(component / "render.py"), environment, "--image", image],
        text=True, capture_output=True, check=True,
    ).stdout
    # The existing ACK manifest checks use Ruby's YAML parser. Parse the
    # actual Kustomize output without requiring a Kubernetes API or PyYAML.
    documents = subprocess.run(
        ["ruby", "-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.load_stream(STDIN.read))"],
        input=bundle, text=True, capture_output=True, check=True,
    ).stdout
    return {(doc["kind"], doc["metadata"]["name"]): doc for doc in json.loads(documents)}


class ManticoreReleaseTest(unittest.TestCase):
    def test_mysql_batch_client_ignores_image_defaults(self):
        with tempfile.TemporaryDirectory() as directory:
            temp = Path(directory)
            # Simulate the Secret reader and image mysql client without
            # installing packages or using a real credential.
            (temp / "cat").write_text("#!/bin/bash\nprintf 'fake-password'\n")
            (temp / "mysql").write_text(
                "#!/bin/bash\nset -e\n"
                "test \"$MYSQL_PWD\" = fake-password\n"
                "test \"$1\" = --no-defaults\n"
                "printf '%s\\n' \"$@\"\n"
            )
            for program in temp.iterdir():
                program.chmod(0o700)
            result = subprocess.run(
                ["bash", str(COMPONENT / "base/admin-sql.sh"), "-e", "SELECT 1"],
                env={**os.environ, "PATH": f"{temp}:{os.environ['PATH']}"},
                text=True, capture_output=True, check=True,
            )
            arguments = result.stdout.splitlines()
            self.assertEqual(arguments[0], "--no-defaults")
            self.assertIn("--batch", arguments)
            self.assertIn("--raw", arguments)
            self.assertIn("--skip-column-names", arguments)
            self.assertNotIn("fake-password", arguments)

    def test_shell_syntax_and_pinned_image(self):
        for path in COMPONENT.rglob("*.sh"):
            with self.subTest(path=path.name):
                subprocess.run(["bash", "-n", str(path)], check=True)
        for environment in ("test", "production"):
            self.assertRegex(
                (COMPONENT / "environments" / environment / "image.lock").read_text().strip(),
                r"^docker\.io/manticoresearch/manticore:\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$",
            )

    def test_operator_wrapper_quotes_inputs_and_keeps_secret_transport_separate(self):
        spec = importlib.util.spec_from_file_location("manticore_release", COMPONENT / "release-test.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        script = module.release_script("/run/release", "a" * 40, "/backup/safe path with 'quotes'")
        subprocess.run(["bash", "-n"], input=script, text=True, check=True)
        self.assertIn("openssl cms -decrypt", script)
        self.assertIn("--password-stdin", script)
        self.assertIn("release-from-node01.sh", script)
        self.assertNotIn("ACCESS_KEY_SECRET", script)
        self.assertNotIn("set -x", script)

    def test_test_overlay_preserves_existing_node_storage_and_workload(self):
        rendered = render_bundle("test")
        name = "huahuo-manticore"
        app = rendered["StatefulSet", name]["spec"]
        pod = app["template"]["spec"]
        self.assertEqual(app["replicas"], 1)
        self.assertNotIn("volumeClaimTemplates", app)
        self.assertEqual(pod["nodeSelector"], {
            "kubernetes.io/hostname": "cn-beijing.172.16.71.173",
            "kubernetes.io/arch": "arm64",
            "kubernetes.io/os": "linux",
        })
        self.assertEqual(pod["containers"][0]["resources"], {
            "requests": {"cpu": "100m", "memory": "384Mi"},
            "limits": {"cpu": "500m", "memory": "1Gi"},
        })
        self.assertEqual(pod["containers"][0]["ports"], [{"name": "http", "containerPort": 9308}])
        self.assertEqual(pod["imagePullSecrets"], [{"name": "acr-credential-secret-aggregation"}])
        volumes = {volume["name"]: volume for volume in pod["volumes"]}
        self.assertEqual(list(volumes), ["data", "config", "auth"])
        self.assertEqual(volumes["data"]["persistentVolumeClaim"], {"claimName": name + "-data"})
        self.assertEqual(volumes["auth"]["secret"]["secretName"], name + "-admin")
        pv = rendered["PersistentVolume", name + "-test-data"]["spec"]
        self.assertEqual(pv["local"]["path"], "/var/lib/container/huahuo-manticore/test")
        self.assertEqual(pv["persistentVolumeReclaimPolicy"], "Retain")
        self.assertEqual(pv["claimRef"], {"namespace": "ns-applications", "name": name + "-data"})
        claim = rendered["PersistentVolumeClaim", name + "-data"]["spec"]
        self.assertEqual(claim["volumeName"], name + "-test-data")
        self.assertEqual(claim["resources"]["requests"]["storage"], "5Gi")
        self.assertEqual(rendered["StorageClass", name + "-test-local"]["volumeBindingMode"], "WaitForFirstConsumer")
        self.assertEqual(rendered["Service", name]["spec"]["selector"], {"app.kubernetes.io/name": name})
        self.assertEqual(rendered["NetworkPolicy", name]["spec"]["egress"], [])
        self.assertEqual(rendered["NetworkPolicy", name]["spec"]["ingress"][0]["from"], MANTICORE_CLIENTS)
        data = rendered["ConfigMap", name + "-config"]["data"]
        paths = {
            "manticore.conf": COMPONENT / "environments/test/manticore.conf",
            "admin-sql.sh": COMPONENT / "base/admin-sql.sh",
            "bootstrap-auth.sh": COMPONENT / "base/bootstrap-auth.sh",
        }
        self.assertEqual(data, {key: path.read_text() for key, path in paths.items()})
        config_sha = hashlib.sha256(b"".join(path.read_bytes() for path in paths.values())).hexdigest()
        self.assertEqual(app["template"]["metadata"]["annotations"]["huahuo.io/config-sha"], config_sha)
        self.assertEqual(len(rendered), 9)

    def test_release_renderer_separates_prerequisites_from_configuration_and_workload(self):
        lock = (COMPONENT / "environments/test/image.lock").read_text().strip()
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory)
            subprocess.run(
                [sys.executable, str(COMPONENT / "render.py"), "test", "--image", lock,
                 "--output-dir", directory],
                check=True,
            )
            prerequisites = (stage / "prerequisites.yaml").read_text()
            self.assertIn("kind: NetworkPolicy\n", prerequisites)
            self.assertIn("kind: PersistentVolumeClaim\n", prerequisites)
            self.assertNotIn("kind: ConfigMap\n", prerequisites)
            self.assertNotIn("kind: StatefulSet\n", prerequisites)
            self.assertIn("kind: ConfigMap\n", (stage / "config.yaml").read_text())
            workload = (stage / "statefulset.yaml").read_text()
            self.assertIn("kind: StatefulSet\n", workload)
            config_sha = (stage / "config-sha").read_text().strip()
            self.assertRegex(config_sha, r"^[a-f0-9]{64}$")
            self.assertIn(f"huahuo.io/config-sha: {config_sha}\n", workload)

    def test_production_overlay_reserves_independent_nodes_and_retained_claims(self):
        name = "huahuo-manticore"
        rendered = render_bundle("production")
        app = rendered["StatefulSet", name]["spec"]
        pod = app["template"]["spec"]
        self.assertGreaterEqual(app["replicas"], 1)
        self.assertLessEqual(app["replicas"], 127)
        self.assertEqual(pod["nodeSelector"]["huahuo.io/manticore-pool"], "production")
        self.assertNotIn("kubernetes.io/hostname", pod["nodeSelector"])
        required = pod["affinity"]["podAntiAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"]
        self.assertEqual(required, [{
            "labelSelector": {"matchLabels": {"app.kubernetes.io/name": name}},
            "topologyKey": "kubernetes.io/hostname",
        }])
        self.assertIn("huahuo.io/manticore-pool", {item["key"] for item in pod["tolerations"]})
        self.assertEqual(app["updateStrategy"]["type"], "OnDelete")
        self.assertEqual(app["persistentVolumeClaimRetentionPolicy"], {"whenDeleted": "Retain", "whenScaled": "Retain"})
        self.assertEqual([c["metadata"]["name"] for c in app["volumeClaimTemplates"]], ["data"])
        self.assertEqual(app["volumeClaimTemplates"][0]["spec"]["accessModes"], ["ReadWriteOnce"])
        self.assertEqual(app["volumeClaimTemplates"][0]["spec"]["storageClassName"], "huahuo-manticore-production")
        self.assertNotIn("data", {volume["name"] for volume in pod["volumes"]})
        self.assertFalse({"PersistentVolume", "PersistentVolumeClaim", "StorageClass"} & {key[0] for key in rendered})
        self.assertEqual(pod["imagePullSecrets"], [{"name": "huahuo-manticore-registry"}])
        config_names = [key[1] for key in rendered if key[0] == "ConfigMap"]
        self.assertEqual(len(config_names), 1)
        self.assertRegex(config_names[0], r"^huahuo-manticore-config-[a-z0-9]+$")
        volumes = {volume["name"]: volume for volume in pod["volumes"]}
        self.assertEqual(volumes["config"]["configMap"]["name"], config_names[0])
        resources = pod["containers"][0]["resources"]
        self.assertEqual(set(resources["requests"]), {"cpu", "memory"})
        self.assertEqual(set(resources["limits"]), {"cpu", "memory"})
        self.assertEqual(rendered["Service", name]["spec"]["selector"], {
            "app.kubernetes.io/name": name, "statefulset.kubernetes.io/pod-name": name + "-0",
        })
        headless = rendered["Service", name + "-headless"]["spec"]
        self.assertEqual(headless["clusterIP"], "None")
        self.assertTrue(headless["publishNotReadyAddresses"])
        self.assertEqual({port["port"] for port in headless["ports"]}, {9308, 9312})
        peers = rendered["NetworkPolicy", name]["spec"]
        self.assertEqual(peers["ingress"], [{
            "from": [{"podSelector": {"matchLabels": {"app.kubernetes.io/name": name}}}],
            "ports": [
                {"protocol": "TCP", "port": 9312},
                {"protocol": "TCP", "port": 9360, "endPort": 9370},
                {"protocol": "UDP", "port": 9360, "endPort": 9370},
            ],
        }])
        self.assertEqual(peers["egress"][0]["to"], peers["ingress"][0]["from"])
        self.assertEqual(peers["egress"][0]["ports"], peers["ingress"][0]["ports"])
        self.assertEqual({port["port"] for port in peers["egress"][1]["ports"]}, {53})
        client = rendered["NetworkPolicy", name + "-client"]["spec"]
        self.assertEqual(client["podSelector"]["matchLabels"]["statefulset.kubernetes.io/pod-name"], name + "-0")
        self.assertEqual(client["ingress"][0]["from"], MANTICORE_CLIENTS)
        self.assertEqual(client["ingress"][0]["ports"], [{"protocol": "TCP", "port": 9308}])
        production_json = json.dumps(list(rendered.values()))
        self.assertNotIn("cn-beijing.172.16.71.173", production_json)
        self.assertNotIn("huahuo-manticore-test-", production_json)

    def test_production_can_render_three_pods_and_an_independent_image(self):
        with tempfile.TemporaryDirectory() as directory:
            component = Path(directory) / "manticore"
            shutil.copytree(COMPONENT, component)
            profile = component / "environments/production"
            overlay = profile / "kustomization.yaml"
            overlay.write_text(re.sub(r"(?m)^(\s+count:) \d+$", r"\1 3", overlay.read_text()))
            new_pin = "sha256:" + "a" * 64
            (profile / "image.lock").write_text(f"docker.io/manticoresearch/manticore:32.1.3@{new_pin}\n")
            config = profile / "manticore.conf"
            config.write_text(config.read_text() + "# new production revision\n")
            image = "example.invalid/production/manticore@" + new_pin
            production = render_bundle("production", component, image)
            name = "huahuo-manticore"
            spec = production["StatefulSet", name]["spec"]
            self.assertEqual(spec["replicas"], 3)
            self.assertEqual(spec["template"]["spec"]["containers"][0]["image"], image)
            self.assertEqual(spec["volumeClaimTemplates"][0]["metadata"]["name"], "data")
            self.assertIn("podAntiAffinity", spec["template"]["spec"]["affinity"])
            self.assertEqual(production["Service", name]["spec"]["selector"]["statefulset.kubernetes.io/pod-name"], name + "-0")
            original_config = next(key for key in render_bundle("production") if key[0] == "ConfigMap")
            self.assertNotIn(original_config, production)
            self.assertEqual(render_bundle("test", component), render_bundle("test"))

    def test_renderer_rejects_a_digest_not_locked_for_environment(self):
        for environment in ("test", "production"):
            result = subprocess.run(
                [sys.executable, str(COMPONENT / "render.py"), environment,
                 "--image", "example.invalid/manticore@sha256:" + "0" * 64],
                text=True, capture_output=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("digest locked for the selected environment", result.stderr)
            self.assertEqual(result.stdout, "")

    def test_production_engine_config_generates_identity_and_peer_listeners(self):
        config = COMPONENT / "environments/production/manticore.conf"
        subprocess.run(["bash", "-n", str(config)], check=True)
        for ordinal, address in ((0, "10.1.0.10"), (2, "10.1.0.12"), (2, "10.1.1.12")):
            with self.subTest(ordinal=ordinal, address=address):
                output = subprocess.run(
                    ["bash", str(config)],
                    env={**os.environ, "POD_NAME": f"huahuo-manticore-{ordinal}", "POD_IP": address},
                    text=True, capture_output=True, check=True,
                ).stdout
                self.assertIn(f"server_id = {ordinal + 1}\n", output)
                self.assertIn(f"node_address = {address}\n", output)
                self.assertIn(f"listen = {address}:9360-9370:replication\n", output)
                self.assertIn("listen = 0.0.0.0:9312\n", output)
                self.assertIn("listen = 127.0.0.1:9306:mysql\n", output)
                self.assertIn("auth = 1\n", output)


if __name__ == "__main__":
    unittest.main()
