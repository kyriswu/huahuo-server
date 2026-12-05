"""Reject accidental exposure of the egress proxy to public client networks."""

from ipaddress import IPv4Network, ip_network
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLIENT_SPACE = tuple(map(IPv4Network, (
    "10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "192.0.2.0/32",
)))


def entries(path):
    lines = [line.strip() for line in path.read_text(encoding="utf-8").splitlines()]
    rules = [line for line in lines if line and not line.startswith("#")]
    if not rules or len(set(rules)) != len(rules):
        raise ValueError(f"{path}: expected unique entries or a deny-by-default placeholder")
    return rules


def validate(directory):
    clients = directory / "clients.txt"
    for rule in entries(clients):
        network = ip_network(rule)
        if not isinstance(network, IPv4Network) or not any(network.subnet_of(space) for space in CLIENT_SPACE):
            raise ValueError(f"{clients}: expected an approved private IPv4 CIDR, got {rule!r}")


if __name__ == "__main__":
    validate(ROOT / "base")
    for overlay in sorted((ROOT / "overlays").glob("*/kustomization.yaml")):
        validate(overlay.parent)
    print("Egress client networks validated.")
