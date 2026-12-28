"""Validate ACK release selection and retain each Deployment's successful digest."""
import argparse
import json
import re
import sys
from pathlib import Path

DATABASE_SERVICES = ("worker", "scheduler", "api-server", "admin")
SERVICES = (*DATABASE_SERVICES, "h5", "web")
RUNTIME = ("worker", "scheduler", "api", "admin")
SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
MIGRATION = re.compile(r"[0-9]{4}_[a-z0-9_]+\.sql")
MAX_JSON_BYTES = 4 * 1024 * 1024


def require(condition):
    if not condition:
        raise ValueError("ACK release state validation failed")


def valid(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def role(service):
    return "api" if service == "api-server" else service


def prepare(plan, state, sha, *, has_h5, had_h5, has_web=False, had_web=False, maintenance=False):
    require(valid(SHA, sha) and state.get("version") == 1 and state.get("status") == "deployed"
            and valid(SHA, state.get("sha")) and valid(DIGEST, state.get("digest")))
    require(valid(SHA, plan.get("baseRevision")))
    require(sha == state["sha"] or plan["baseRevision"] == state["sha"])
    services = plan.get("services")
    require(isinstance(services, list) and 1 <= len(services) <= len(SERVICES)
            and all(isinstance(item, str) and item in SERVICES for item in services))
    require(len(set(services)) == len(services))
    require(not had_h5 or has_h5)
    require("h5" not in services or has_h5)
    require(not (has_h5 and not had_h5) or "h5" in services)
    require(not had_web or has_web)
    require("web" not in services or has_web)
    require(not (has_web and not had_web) or "web" in services)
    expected = (*RUNTIME, *(("h5",) if had_h5 else ()), *(("web",) if had_web else ()))
    digests = state.get("roleDigests", {item: state["digest"] for item in expected})
    require(isinstance(digests, dict) and set(digests) == set(expected)
            and all(valid(DIGEST, value) for value in digests.values()))
    dependencies = plan.get("dependencies", [])
    require(isinstance(dependencies, list))
    migrations = plan["database"]["migrations"]
    require(isinstance(migrations, list) and all(valid(MIGRATION, item) for item in migrations))
    require(not migrations or set(DATABASE_SERVICES).issubset(services))
    automatic_migrations = []
    maintenance_migrations = []
    if maintenance:
        rollout = plan.get("rollout", {})
        plan_id = plan.get("id")
        approved_plans = json.loads(Path(__file__).with_name("test-maintenance-plans.json").read_text())
        approved = approved_plans.get(plan_id) if isinstance(plan_id, str) else None
        require(sha != state["sha"] and approved is not None
                and isinstance(rollout, dict) and rollout.get("mode") == "maintenance"
                and rollout.get("pendingPrerequisites", []) == []
                and plan.get("compatibility") == {
                    "database": approved.get("databaseCompatible", False), "api": approved["apiCompatible"],
                    "tasks": approved.get("tasksCompatible", True),
                    "configuration": approved.get("configurationCompatible", True)}
                and set(services) == set(DATABASE_SERVICES) and migrations == approved["migrations"]
                and plan["database"].get("preflightSql") == f"scripts/release/changes/{plan_id}/preflight-db.sql")
        maintenance_migrations = [int(item[:4]) for item in migrations]
    elif "rollout" in plan:
        rollout = plan["rollout"]
        compatibility = plan.get("compatibility")
        require(isinstance(rollout, dict) and rollout.get("mode") in ("automatic", "staged")
                and rollout.get("pendingPrerequisites", []) == []
                and isinstance(compatibility, dict)
                and set(compatibility) == {"database", "api", "tasks", "configuration"}
                and all(value is True for value in compatibility.values())
                and "bootstrap" not in plan["database"])
        if migrations and sha != state["sha"]:
            automatic_migrations = sorted(int(item[:4]) for item in migrations)
            require(automatic_migrations[0] > 1 and automatic_migrations == list(
                range(automatic_migrations[0], automatic_migrations[-1] + 1)))
    changes = plan["configuration"]["changes"]
    require(isinstance(changes, list))
    for change in changes:
        targets = change["roles"]
        require(isinstance(targets, list) and targets
                and all(isinstance(item, str) and item in (*SERVICES, "migrate") for item in targets))
        require(change.get("operation") in ("add", "change", "remove") and type(change.get("required")) is bool)
        if change["operation"] != "remove" or change["required"]:
            require(all(item == "migrate" or item in services for item in targets))
    return {"revision": sha, "baseRevision": state["sha"], "hasH5": has_h5, "hasWeb": has_web, "automaticMigrations": automatic_migrations,
            "maintenanceMigrations": maintenance_migrations, "checkExternal": bool(dependencies),
            "services": [item for item in SERVICES if item in services], "roleDigests": dict(digests)}


def success_record(prepared, sha, digest):
    require(valid(SHA, sha) and valid(DIGEST, digest) and prepared["revision"] == sha)
    digests = dict(prepared["roleDigests"])
    for service in prepared["services"]:
        digests[role(service)] = digest
    expected = {*RUNTIME, *({"h5"} if prepared["hasH5"] else set()), *({"web"} if prepared.get("hasWeb") else set())}
    require(set(digests) == expected and all(valid(DIGEST, value) for value in digests.values()))
    return {"version": 1, "sha": sha, "status": "deployed", "digest": digest,
            "roleDigests": digests, "updatedRoles": list(prepared["services"])}


def matches(role_digests, deployments, repository, *, paused_runtime=False, allow_unready_h5=False):
    try:
        items = deployments["items"]
        if not isinstance(items, list) or len(items) != len(role_digests):
            return False
        seen = set()
        found_paused = False
        for item in items:
            metadata = item["metadata"]
            name = metadata["name"]
            key = name.removeprefix("huahuo-")
            if (key not in role_digests or name != f"huahuo-{key}" or key in seen
                    or item["kind"] != "Deployment" or metadata.get("namespace") != "ns-applications"
                    or metadata.get("deletionTimestamp")):
                return False
            seen.add(key)
            container, = item["spec"]["template"]["spec"]["containers"]
            if container["name"] != key or container["image"] != f"{repository}@{role_digests[key]}":
                return False
            desired = item["spec"]["replicas"]
            generation = metadata["generation"]
            status = item.get("status", {})
            if type(desired) is not int or type(generation) is not int or generation < 1:
                return False
            if key == "h5" and allow_unready_h5 and not paused_runtime:
                if desired < 0:
                    return False
                continue
            if paused_runtime:
                if desired < 0 or (key in ("h5", "web") and desired < 1):
                    return False
                # The recovery controller checks observed generation and actual Pods after drain.
                found_paused |= key in RUNTIME and desired == 0
                continue
            if (desired < 1
                    or status.get("observedGeneration") != generation
                    or any(status.get(field) != desired for field in ("replicas", "updatedReplicas", "availableReplicas"))):
                return False
        return seen == set(role_digests) and (not paused_runtime or found_paused)
    except (KeyError, ValueError, AttributeError, TypeError):
        return False


def read_json(stream):
    source = stream.read(MAX_JSON_BYTES + 1)
    require(len(source) <= MAX_JSON_BYTES)
    result = json.loads(source)
    require(isinstance(result, dict))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    selection = commands.add_parser("prepare")
    selection.add_argument("--maintenance", action="store_true")
    selection.add_argument("--state", type=Path, required=True)
    selection.add_argument("--sha", required=True)
    selection.add_argument("--has-h5", choices=("true", "false"), required=True)
    selection.add_argument("--had-h5", choices=("true", "false"), required=True)
    selection.add_argument("--has-web", choices=("true", "false"), default="false")
    selection.add_argument("--had-web", choices=("true", "false"), default="false")
    baseline = commands.add_parser("matches")
    baseline.add_argument("--digests", required=True)
    baseline.add_argument("--repository", required=True)
    baseline.add_argument("--paused-runtime", action="store_true")
    baseline.add_argument("--allow-unready-h5", action="store_true")
    record = commands.add_parser("record")
    record.add_argument("--sha", required=True)
    record.add_argument("--digest", required=True)
    initial = commands.add_parser("initial")
    initial.add_argument("--sha", required=True)
    initial.add_argument("--digest", required=True)
    initial.add_argument("--has-h5", choices=("true", "false"), required=True)
    initial.add_argument("--has-web", choices=("true", "false"), default="false")
    args = parser.parse_args()
    try:
        if args.command == "prepare":
            with args.state.open() as stream:
                state = read_json(stream)
            result = prepare(read_json(sys.stdin), state, args.sha,
                             has_h5=args.has_h5 == "true", had_h5=args.had_h5 == "true", has_web=args.has_web == "true",
                             had_web=args.had_web == "true", maintenance=args.maintenance)
        elif args.command == "matches":
            digests = json.loads(args.digests)
            require(isinstance(digests, dict) and set(RUNTIME).issubset(digests)
                    and set(digests).issubset((*RUNTIME, "h5", "web"))
                    and all(valid(DIGEST, value) for value in digests.values()))
            return 0 if matches(digests, read_json(sys.stdin), args.repository,
                                paused_runtime=args.paused_runtime, allow_unready_h5=args.allow_unready_h5) else 1
        elif args.command == "record":
            result = success_record(read_json(sys.stdin), args.sha, args.digest)
        else:
            has_h5 = args.has_h5 == "true"
            has_web = args.has_web == "true"
            selected = [*DATABASE_SERVICES, *(["h5"] if has_h5 else []), *(["web"] if has_web else [])]
            result = success_record({"revision": args.sha, "roleDigests": {}, "hasH5": has_h5, "hasWeb": has_web,
                                     "services": selected}, args.sha, args.digest)
        print(json.dumps(result, separators=(",", ":")))
        return 0
    except (OSError, ValueError, KeyError, TypeError):
        print("ACK release state validation failed", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
