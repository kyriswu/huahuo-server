"""Exercise the deployed proxy configuration with isolated Docker fixtures."""

from contextlib import ExitStack
from http.client import HTTPSConnection, HTTPResponse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
from uuid import uuid4


TEST_FILE = Path(__file__).resolve()
BASE = TEST_FILE.parent.parent / "base"
PYTHON_IMAGE = "docker.io/library/python:3.11-slim-trixie"
ORIGIN_HOST = "api.justoneapi.test"
SECOND_ORIGIN_HOST = "second-provider.test"
EXCEPTION_HOST = "vector-provider.test"
EXCEPTION_PORT = 19530
ORIGIN_BODY = b"local HTTPS origin\n"
CERT = "/certs/cert.pem"
KEY = "/certs/key.pem"
READINESS_PROBE = r"""response=$(printf 'GET / HTTP/1.0\r\n\r\n' | timeout 2 nc -w 1 "$NODE_IP" 3128 | head -n 1)
case "$response" in
  HTTP/1.[01]\ 403\ *) exit 0 ;;
  *) exit 1 ;;
esac"""
ZOMBIES = r"""for file in /proc/[0-9]*/stat; do
  [ -r "$file" ] || continue
  read -r pid comm state rest < "$file" || continue
  [ "$state" != Z ] || printf '%s %s\n' "$pid" "$comm"
done"""


class OriginHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", str(len(ORIGIN_BODY)))
        self.end_headers()
        self.wfile.write(ORIGIN_BODY)


def serve_origin():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(CERT, KEY)
    with ThreadingHTTPServer(("0.0.0.0", 443), OriginHandler) as server, \
            ThreadingHTTPServer(("0.0.0.0", EXCEPTION_PORT), OriginHandler) as exception_server:
        server.socket = context.wrap_socket(server.socket, server_side=True)
        exception_server.socket = context.wrap_socket(exception_server.socket, server_side=True)
        Thread(target=exception_server.serve_forever, daemon=True).start()
        server.serve_forever()


def wait_for_port(host, port):
    deadline = time.monotonic() + 15
    while True:
        try:
            with socket.create_connection((host, port), timeout=1):
                return
        except OSError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.2)


def check_connect(proxy_ip, host, port, expected):
    authority = f"{host}:{port}"
    with socket.create_connection((proxy_ip, 3128), timeout=5) as connection:
        connection.sendall(
            f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n".encode("ascii")
        )
        with HTTPResponse(connection, method="CONNECT") as response:
            response.begin()
            assert response.status == expected, (
                f"CONNECT {authority}: expected {expected}, received {response.status}"
            )

        if expected == 200:
            context = ssl.create_default_context(cafile=CERT)
            with context.wrap_socket(connection, server_hostname=host) as tunnel:
                tunnel.sendall(f"GET / HTTP/1.1\r\nHost: {host}\r\n\r\n".encode("ascii"))
                with HTTPResponse(tunnel) as response:
                    response.begin()
                    assert response.status == 200 and response.read() == ORIGIN_BODY


def exercise_proxy(proxy_ip, origin_ip, mode):
    for host, port in ((ORIGIN_HOST, 443), (EXCEPTION_HOST, EXCEPTION_PORT)):
        wait_for_port(host, port)
        origin = HTTPSConnection(host, port, timeout=5, context=ssl.create_default_context(cafile=CERT))
        try:
            origin.request("GET", "/")
            with origin.getresponse() as response:
                assert response.status == 200 and response.read() == ORIGIN_BODY
        finally:
            origin.close()

    wait_for_port(proxy_ip, 3128)
    if mode == "private":
        check_connect(proxy_ip, ORIGIN_HOST, 443, 403)
        check_connect(proxy_ip, origin_ip, 443, 403)
    else:
        check_connect(proxy_ip, ORIGIN_HOST, 443, 200)
        check_connect(proxy_ip, SECOND_ORIGIN_HOST, 443, 200)
        check_connect(proxy_ip, ORIGIN_HOST, 8443, 403)
    check_connect(proxy_ip, EXCEPTION_HOST, EXCEPTION_PORT, 200 if mode == "global" else 403)
    check_connect(proxy_ip, SECOND_ORIGIN_HOST, EXCEPTION_PORT, 403)
    check_connect(proxy_ip, origin_ip, EXCEPTION_PORT, 403)


def docker(*args, check=True):
    return subprocess.run(["docker", *args], check=check, text=True, stdout=subprocess.PIPE).stdout


def check_probe_reaps_children(proxy):
    # BusyBox timeout forks a watcher that can outlive nc. Give it time to exit
    # so the assertion detects a real orphan that PID 1 failed to reap.
    for _ in range(12):
        docker("exec", proxy, "/bin/sh", "-ec", READINESS_PROBE)
    time.sleep(3)
    zombies = docker("exec", proxy, "/bin/sh", "-ec", ZOMBIES).strip()
    assert not zombies, f"readiness probe left zombie processes: {zombies}"


def check_probe_lifecycle(image, user):
    proxy = f"egress-test-reaping-{uuid4().hex[:12]}"
    with ExitStack() as cleanup:
        cleanup.callback(docker, "rm", "-f", proxy, check=False)
        docker(
            "run", "-d", "--name", proxy, "--network", "none",
            "--user", user, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--read-only", "--tmpfs", "/tmp:rw,size=16m",
            "-e", "NODE_IP=127.0.0.1", "-v", f"{BASE}:/etc/egress-proxy:ro",
            "--entrypoint", "/bin/sh", image, "/etc/egress-proxy/start.sh",
        )
        for _ in range(40):
            try:
                docker("exec", proxy, "/bin/sh", "-ec",
                       r"""printf 'GET / HTTP/1.0\r\n\r\n' | nc -w 1 "$NODE_IP" 3128 | grep -q '403'""")
                break
            except subprocess.CalledProcessError:
                time.sleep(0.1)
        else:
            raise RuntimeError("proxy readiness did not become available")
        check_probe_reaps_children(proxy)
        docker("stop", "--time", "5", proxy)
        exit_code = docker("inspect", "--format", "{{.State.ExitCode}}", proxy).strip()
        assert exit_code == "0", f"proxy did not shut down cleanly: {exit_code}"
    print("PASS readiness probe process reaping and graceful shutdown", flush=True)


def run_fixture(name, subnet, certs, config, image, user):
    prefix = subnet.rsplit(".", 1)[0]
    origin_ip, proxy_ip = f"{prefix}.10", f"{prefix}.11"
    network = f"egress-test-{name}-{uuid4().hex[:12]}"
    origin, proxy = f"{network}-origin", f"{network}-proxy"
    (config / "clients.txt").write_text(f"{origin_ip}/32\n", encoding="ascii")
    exceptions = config / "connect-exceptions.txt"
    if name == "default":
        exceptions.write_bytes((BASE / exceptions.name).read_bytes())
    else:
        exceptions.write_text(f"{EXCEPTION_HOST} {EXCEPTION_PORT}\n", encoding="ascii")

    with ExitStack() as cleanup:
        docker("network", "create", "--internal", "--subnet", subnet, network)
        cleanup.callback(docker, "network", "rm", network, check=False)
        cleanup.callback(docker, "rm", "-f", origin, check=False)
        docker(
            "run", "-d", "--name", origin, "--network", network, "--ip", origin_ip,
            "--network-alias", ORIGIN_HOST, "--network-alias", SECOND_ORIGIN_HOST,
            "--network-alias", EXCEPTION_HOST,
            "-v", f"{TEST_FILE}:/test-proxy.py:ro", "-v", f"{certs}:/certs:ro",
            PYTHON_IMAGE, "python", "/test-proxy.py", "origin",
        )
        cleanup.callback(docker, "rm", "-f", proxy, check=False)
        try:
            docker(
                "run", "-d", "--name", proxy, "--network", network, "--ip", proxy_ip,
                "--user", user, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                "--read-only", "--tmpfs", "/tmp:rw,size=16m", "-e", f"NODE_IP={proxy_ip}",
                "-v", f"{config}:/etc/egress-proxy:ro", "--entrypoint", "/bin/sh",
                image, "/etc/egress-proxy/start.sh",
            )
            docker("exec", origin, "python", "/test-proxy.py", "client", proxy_ip, origin_ip, name)
            if name == "global":
                docker("run", "--rm", "--network", network, "--ip", f"{prefix}.12",
                       "-v", f"{TEST_FILE}:/test-proxy.py:ro", PYTHON_IMAGE,
                       "python", "/test-proxy.py", "denied-client", proxy_ip)
        except subprocess.CalledProcessError:
            print(docker("logs", proxy, check=False), file=sys.stderr)
            print(docker("logs", origin, check=False), file=sys.stderr)
            raise
    print(f"PASS {name} destination checks", flush=True)


def main(probe_only=False):
    manifest = (BASE / "daemonset.yaml").read_text(encoding="utf-8").splitlines()
    fields = dict(line.strip().split(": ", 1) for line in manifest if ": " in line)
    user = f"{fields['runAsUser']}:{fields['runAsGroup']}"
    check_probe_lifecycle(fields["image"], user)
    if probe_only:
        return

    with TemporaryDirectory(prefix=".egress-test-", dir=TEST_FILE.parent) as temporary:
        certs = Path(temporary)
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
             "-subj", f"/CN={ORIGIN_HOST}", "-addext",
             f"subjectAltName=DNS:{ORIGIN_HOST},DNS:{SECOND_ORIGIN_HOST},DNS:{EXCEPTION_HOST}",
             "-keyout", str(certs / "key.pem"), "-out", str(certs / "cert.pem")],
            check=True, stderr=subprocess.PIPE,
        )
        config = certs / "config"
        config.mkdir()
        for filename in ("start.sh", "proxy.cfg"):
            (config / filename).write_bytes((BASE / filename).read_bytes())

        # Both subnets are internal to Docker. The first exercises the public-IP ACL path.
        run_fixture("default", "11.244.75.0/24", certs, config, fields["image"], user)
        run_fixture("global", "11.244.75.0/24", certs, config, fields["image"], user)
        run_fixture("private", "10.198.27.0/24", certs, config, fields["image"], user)


if __name__ == "__main__":
    if sys.argv[1:] == ["origin"]:
        serve_origin()
    elif len(sys.argv) == 5 and sys.argv[1] == "client":
        exercise_proxy(sys.argv[2], sys.argv[3], sys.argv[4])
    elif len(sys.argv) == 3 and sys.argv[1] == "denied-client":
        check_connect(sys.argv[2], ORIGIN_HOST, 443, 403)
        check_connect(sys.argv[2], EXCEPTION_HOST, EXCEPTION_PORT, 403)
    elif sys.argv[1:] == ["probe-reaping"]:
        main(probe_only=True)
    else:
        main()
