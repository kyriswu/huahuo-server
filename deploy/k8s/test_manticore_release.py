import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

COMPONENT = Path(__file__).resolve().parent / "manticore"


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
                ["bash", str(COMPONENT / "admin-sql.sh"), "-e", "SELECT 1"],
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
        for path in COMPONENT.glob("*.sh"):
            with self.subTest(path=path.name):
                subprocess.run(["bash", "-n", str(path)], check=True)
        self.assertRegex(
            (COMPONENT / "image.lock").read_text().strip(),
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


if __name__ == "__main__":
    unittest.main()
