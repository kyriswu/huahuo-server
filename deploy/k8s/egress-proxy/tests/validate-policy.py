"""Validate egress proxy client networks and explicit CONNECT destinations."""

from ipaddress import IPv4Network, ip_network
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
CLIENT_SPACE = tuple(map(IPv4Network, (
    "10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "192.0.2.0/32",
)))


def entries(path, *, allow_empty=False):
    lines = [line.strip() for line in path.read_text(encoding="utf-8").splitlines()]
    rules = [line for line in lines if line and not line.startswith("#")]
    if (not rules and not allow_empty) or len(set(rules)) != len(rules):
        raise ValueError(f"{path}: expected unique entries or a deny-by-default placeholder")
    return rules


def validate(directory):
    clients = directory / "clients.txt"
    for rule in entries(clients):
        network = ip_network(rule)
        if not isinstance(network, IPv4Network) or not any(network.subnet_of(space) for space in CLIENT_SPACE):
            raise ValueError(f"{clients}: expected an approved private IPv4 CIDR, got {rule!r}")
    exceptions = directory / "connect-exceptions.txt"
    if exceptions.exists():
        for rule in entries(exceptions, allow_empty=True):
            parts = rule.split()
            if len(parts) != 2:
                raise ValueError(f"{exceptions}: expected an exact hostname and a port, got {rule!r}")
            host, port = parts
            if (len(host) > 253 or not re.fullmatch(
                    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?", host)
                    or not re.fullmatch(r"[1-9][0-9]{0,4}", port) or int(port) > 65535):
                raise ValueError(f"{exceptions}: invalid CONNECT destination {rule!r}")


if __name__ == "__main__":
    validate(ROOT / "base")
    for overlay in sorted((ROOT / "overlays").glob("*/kustomization.yaml")):
        validate(overlay.parent)
    print("Egress client networks and CONNECT destinations validated.")
