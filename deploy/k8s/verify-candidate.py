#!/usr/bin/env python3
"""Verify a candidate Server image and optionally release it to the selected ACK cluster."""

import argparse
import copy
import ipaddress
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

from release_progress import emit

NAMESPACE = "ns-applications"
ENVIRONMENT = os.environ.get("HUAHUO_RELEASE_ENVIRONMENT", "test")
if ENVIRONMENT not in ("test", "production"):
    raise ValueError("invalid release environment")
RUNTIME_ROLES = ("api", "worker", "scheduler", "admin")
QUEUE_RESET_VERSIONS = [52]
ROLES = (*RUNTIME_ROLES, "migrate")
JOB_DEADLINE_SECONDS = 120
JOB_WAIT_SECONDS = 150
COMMAND_TIMEOUT_SECONDS = 15
LOG_LIMIT_BYTES = 16384
ROLLOUT_SECONDS = 180
MAX_ROLLOUT_SECONDS = 3900
RELEASE_ORDER = ("worker", "scheduler", "api", "admin")
DB_ROLES = {role: "huahuo_normal" for role in RUNTIME_ROLES} | {"migrate": "huahuo_migrator"}
TARGET_GUARD = """
import {spawnSync} from 'node:child_process';
import {loadConfig} from './dist/config/config.js';
import {poolFor} from './dist/plugins/dependencies.js';

try {
  const [host, port, database, expectedRole, action] = process.argv.slice(1);
  if (!['config', 'rollout-config', 'migrate', 'migrate-incremental'].includes(action)) throw new Error();
  const rolling = ['rollout-config', 'migrate-incremental'].includes(action);
  const config = loadConfig(process.env.SERVICE_ROLE);
  const url = new URL(config.databaseUrl);
  if (config.appEnv !== '__DEPLOY_ENV__' || url.hostname.toLowerCase() !== host.toLowerCase()
      || (url.port || '5432') !== port || url.search || url.hash
      || decodeURIComponent(url.pathname.slice(1)) !== database
      || decodeURIComponent(url.username) !== expectedRole) throw new Error();
  if (['api-server', 'worker'].includes(config.role) && config.storageDriver === 'local') throw new Error();

  if (config.appEnv === 'production' && ['api-server', 'worker'].includes(config.role)) {
    const {MILVUS_ADDRESS, ZILLIZ_ENDPOINT, VOICEPRINT_MILVUS_DATABASE} = process.env;
    if (!/^in[0-9]+-[a-f0-9]+-privatelink\\.ali-cn-beijing\\.vectordb\\.zilliz\\.com\\.cn:19530$/.test(MILVUS_ADDRESS)
        || ZILLIZ_ENDPOINT !== 'https://' + MILVUS_ADDRESS || !config.milvus.tls
        || config.milvus.database !== 'huahuo_online' || VOICEPRINT_MILVUS_DATABASE !== config.milvus.database) {
      console.error(JSON.stringify({status: 'failed', code: 'INVALID_CONFIG:PRODUCTION_ZILLIZ_TARGET'}));
      process.exit(1);
    }
  }

  url.port = port;
  const pool = poolFor({...config, databaseUrl: url.href});
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const {rows: [target]} = await client.query(`SELECT current_database() AS database_name,
        current_user AS role_name, NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
          AND c.relkind IN ('r','p','v','m','S','f')
      ) AS empty`);
      if (!target || target.database_name !== database || target.role_name !== expectedRole
          || target.empty === rolling) throw new Error();
      await client.query('ROLLBACK');
    } finally { client.release(); }
  } finally { await pool.end(); }

  const args = action.startsWith('migrate') ? process.argv.slice(6) : ['dist/entrypoints/release-gate.js', 'config'];
  if (!args.length) throw new Error();
  const child = spawnSync(process.execPath, args, {
    stdio: 'inherit', env: {...process.env, DATABASE_URL: url.href},
  });
  process.exitCode = child.status ?? 1;
} catch {
  console.error(JSON.stringify({status: 'failed', code: 'RELEASE_BOOTSTRAP_TARGET_INVALID'}));
  process.exitCode = 1;
}
"""


class VerificationError(Exception):
    def __init__(self, message, *, reason=None):
        super().__init__(message)
        self.reason = reason
        self.diagnostic = None


def run(command, operation, *, source=None, timeout=COMMAND_TIMEOUT_SECONDS):
    try:
        completed = subprocess.run(
            command, input=source, capture_output=True, text=True, check=True, timeout=timeout,
        )
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise VerificationError(f"{operation} failed") from None
    return completed.stdout


def parse_object(source, operation):
    try:
        result = json.loads(source)
    except (ValueError, RecursionError):
        raise VerificationError(f"{operation} returned invalid JSON") from None
    if not isinstance(result, dict):
        raise VerificationError(f"{operation} returned an invalid object")
    return result


def kubectl(context, operation, *arguments, source=None, timeout=COMMAND_TIMEOUT_SECONDS):
    return run(
        ["kubectl", "--context", context, "--namespace", NAMESPACE, *arguments],
        operation, source=source, timeout=timeout,
    )


def read_workload(context, role, image):
    renderer = Path(__file__).with_name("render.py")
    command = [sys.executable, str(renderer), role, "--image", image]
    if ENVIRONMENT == "production":
        command.extend(["--environment", ENVIRONMENT])
    manifest = run(command, f"render {role}")
    operation = f"parse {role} workload"
    parsed = kubectl(
        context, operation, "create", "--dry-run=client", "--validate=false", "-o", "json", "-f", "-",
        source=manifest,
    )
    workload = parse_object(parsed, operation)
    try:
        kind = "Job" if role == "migrate" else "Deployment"
        metadata = workload["metadata"]
        if (workload["kind"] != kind or metadata["namespace"] != NAMESPACE
                or (kind == "Deployment" and metadata["name"] != f"huahuo-{role}")):
            raise ValueError
        pod = workload["spec"]["template"]["spec"]
        container, = pod["containers"]
        expected_role = "api-server" if role == "api" else role
        env = {entry["name"]: entry.get("value") for entry in container["env"]}
        if (pod.get("initContainers") or container["image"] != image
                or env.get("APP_ENV") != ENVIRONMENT or env.get("SERVICE_ROLE") != expected_role):
            raise ValueError
    except (KeyError, ValueError, AttributeError, TypeError):
        raise VerificationError(f"unexpected manifest for {role}") from None
    return workload


def target_command(role, target, action):
    host, port, database = target
    return ["node", "--input-type=module", "-e", TARGET_GUARD.replace("__DEPLOY_ENV__", ENVIRONMENT), host, str(port), database, DB_ROLES[role], action]


def submit_job(context, job):
    operation = "create release Job"
    prefix = job["metadata"]["generateName"]
    response = parse_object(kubectl(context, operation, "create", "-f", "-", "-o", "json", source=json.dumps(job)), operation)
    metadata = response.get("metadata")
    name = metadata.get("name") if isinstance(metadata, dict) else None
    if not isinstance(name, str) or re.fullmatch(re.escape(prefix) + r"[a-z0-9]{1,15}", name) is None:
        raise VerificationError("create release Job returned an invalid name")
    return f"job/{name}"


def create_job(context, role, stage, workload_pod, target=None, *, rollout=False, smoke_identity=None):
    container = dict(workload_pod["containers"][0])
    for key in ("args", "lifecycle", "livenessProbe", "readinessProbe", "startupProbe", "ports"):
        container.pop(key, None)
    container.update(command=["node", "dist/entrypoints/release-gate.js", stage], imagePullPolicy="Always")
    if smoke_identity is not None:
        program = Path(__file__).with_name("production-smoke.mjs").read_text()
        container["command"] = ["node", "--input-type=module", "-e", program, stage, *smoke_identity]
    elif target is not None:
        container["command"] = target_command(role, target, "rollout-config" if rollout else "config")
    pod = {
        **workload_pod,
        "containers": [container],
        "restartPolicy": "Never",
        "terminationGracePeriodSeconds": 10,
    }
    labels = {"app.kubernetes.io/name": "huahuo-server-verifier", "app.kubernetes.io/component": role}
    prefix = f"huahuo-verify-{role}-{stage}-"
    job = {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {"generateName": prefix, "namespace": NAMESPACE, "labels": labels},
        "spec": {
            "backoffLimit": 0,
            "activeDeadlineSeconds": JOB_DEADLINE_SECONDS,
            "ttlSecondsAfterFinished": 3600,
            "template": {"metadata": {"labels": labels}, "spec": pod},
        },
    }
    return submit_job(context, job)


def production_smoke(context, image, identity_file, stage):
    # Only IDs cross the Job boundary. The signing key and access token stay in the API container.
    lines = identity_file.read_text().splitlines()
    keys = ("SMOKE_USER_ID", "SMOKE_WORKSPACE_ID")
    if len(lines) != len(keys) or not all(
            re.fullmatch(key + r"=[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", line)
            for key, line in zip(keys, lines)):
        raise VerificationError("invalid production smoke identity")
    identity = [line.split("=")[1] for line in lines]
    pod = read_workload(context, "api", image)["spec"]["template"]["spec"]
    gateway_ip = os.getenv("HUAHUO_PRODUCTION_GATEWAY_IP")
    if gateway_ip:
        try:
            address = ipaddress.IPv4Address(gateway_ip)
        except ValueError:
            raise VerificationError("invalid private gateway address") from None
        if not address.is_private or address.is_loopback or address.is_link_local or address.is_unspecified:
            raise VerificationError("invalid private gateway address")
        # Only this Job uses the internal route. Preserve the public Host, TLS SNI and certificate validation.
        pod["hostAliases"] = [{"ip": str(address), "hostnames": ["api.huahuoai.net"]}]
    job = create_job(context, "api", stage, pod, smoke_identity=identity)
    if not wait_for_job(context, job):
        raise VerificationError(f"{stage} failed ({job})")
    print(f"Verified api/{stage} ({job})", flush=True)


def pending_pod_reason(context, job, timeout):
    operation = "read verifier Pod status"
    try:
        raw = kubectl(context, operation, "get", "pods", "-l", f"batch.kubernetes.io/job-name={job.split('/')[1]}",
                      "-o", "json", timeout=timeout)
        pods = parse_object(raw, operation)["items"]
        for pod in pods:
            status = pod.get("status", {})
            for condition in status.get("conditions", []):
                if condition.get("type") == "PodScheduled" and condition.get("reason") == "Unschedulable":
                    message = condition.get("message", "")
                    if "Insufficient cpu" in message:
                        return "INSUFFICIENT_CPU"
                    if "Insufficient memory" in message:
                        return "INSUFFICIENT_MEMORY"
                    return "UNSCHEDULABLE"
            for container in status.get("containerStatuses", []):
                reason = container.get("state", {}).get("waiting", {}).get("reason")
                if reason in ("ImagePullBackOff", "ErrImagePull"):
                    return "IMAGE_PULL_FAILED"
                if reason in ("CreateContainerConfigError", "CreateContainerError"):
                    return "CONTAINER_START_FAILED"
        return "" if pods else None
    except (VerificationError, KeyError, AttributeError, TypeError):
        return None


def wait_for_job(context, job, timeout=JOB_WAIT_SECONDS):
    deadline = time.monotonic() + timeout
    next_pod_check = 0
    pending_reason = None
    while (remaining := deadline - time.monotonic()) > 0:
        operation = "read verifier Job status"
        raw = kubectl(context, operation, "get", job, "-o", "json", timeout=min(COMMAND_TIMEOUT_SECONDS, remaining))
        try:
            conditions = parse_object(raw, operation).get("status", {}).get("conditions", [])
            completed = {item["type"]: item.get("reason") for item in conditions if item.get("status") == "True"}
        except (KeyError, AttributeError, TypeError):
            raise VerificationError("invalid verifier Job status") from None
        if "Failed" in completed:
            if completed["Failed"] == "DeadlineExceeded":
                raise VerificationError("verifier Job exceeded its deadline", reason=pending_reason or "DEADLINE_EXCEEDED")
            return False
        if "Complete" in completed:
            return True
        now = time.monotonic()
        if now >= next_pod_check and deadline - now > 1:
            # A deadline can delete the Pending Pod before the Job reports failure.
            observed = pending_pod_reason(context, job, min(2, deadline - now))
            if observed is not None:
                pending_reason = observed
            next_pod_check = now + 5
        time.sleep(min(1, max(0, deadline - time.monotonic())))
    raise VerificationError("timed out waiting for verifier Job", reason=pending_reason or "DEADLINE_EXCEEDED")


def verify_result(source, success, role, stage, *, allowed_migrations=(), maintenance=False):
    if not success:
        if source == {"status": "failed", "code": "RELEASE_DATABASE_NOT_INITIALIZED"}:
            raise VerificationError("database is uninitialized; initialize the database separately",
                                    reason="DATABASE_NOT_INITIALIZED")
        if isinstance(source, dict) and source.get("status") == "failed":
            code = source.get("code")
            if isinstance(code, str) and re.fullmatch(r"(?:RELEASE_|DATABASE_|MIGRATION_|INVALID_CONFIG:)[A-Z0-9_:]{1,96}", code):
                reasons = {
                    "RELEASE_BOOTSTRAP_TARGET_INVALID": "DATABASE_TARGET_INVALID",
                    "RELEASE_CONFIGURATION_ASSERTION_FAILED": "INVALID_CONFIGURATION",
                    "RELEASE_CONFIGURATION_MISSING": "INVALID_CONFIGURATION",
                    "RELEASE_MIGRATIONS_PENDING": "MIGRATIONS_PENDING",
                    "RELEASE_DB_PREFLIGHT_FAILED": "DATABASE_PREFLIGHT_FAILED",
                    "RELEASE_UNDECLARED_MIGRATION": "MIGRATION_SCOPE_CHANGED",
                    "RELEASE_RUNTIME_NOT_READY": "DEPENDENCY_NOT_READY",
                    "RELEASE_EXTERNAL_CHECK_FAILED": "EXTERNAL_CHECK_FAILED",
                    "RELEASE_ASSET_OUTLINES_MISSING": "ASSET_OUTLINES_MISSING",
                    "RELEASE_ASSET_OUTLINES_UNAVAILABLE": "ASSET_OUTLINES_UNAVAILABLE",
                }
                reason = "INVALID_CONFIGURATION" if code.startswith("INVALID_CONFIG:") else reasons.get(code)
                raise VerificationError(code, reason=reason)
        raise VerificationError("verifier Job failed")
    expected_role = "api-server" if role == "api" else role
    if (set(source) != {"status", "stage", "role", "automaticReleaseReady", "result"}
            or source["status"] != "passed" or source["stage"] != stage or source["role"] != expected_role
            or not isinstance(source["result"], dict)):
        raise VerificationError("verifier Job returned an invalid result")
    if source["automaticReleaseReady"] is not (not maintenance):
        raise VerificationError("candidate did not pass the automatic release compatibility checks")
    result = source["result"]
    if stage in ("db-preflight", "maintenance-baseline"):
        pending = result.get("pending")
        if not isinstance(pending, list):
            raise VerificationError("database preflight returned an invalid pending migration list")
        if pending and not allowed_migrations:
            raise VerificationError("database has pending migrations; this check does not run them", reason="MIGRATIONS_PENDING")
        current, target = result.get("current"), result.get("target")
        if type(current) is not int or type(target) is not int or not 1 <= current <= target <= 9999:
            raise VerificationError("database preflight returned inconsistent schema versions")
        if allowed_migrations and (
                target != allowed_migrations[-1] or current < allowed_migrations[0] - 1
                or any(type(version) is not int for version in pending)
                or pending != list(range(current + 1, target + 1))):
            raise VerificationError("pending migrations differ from the reviewed plan", reason="MIGRATION_SCOPE_CHANGED")
        if not allowed_migrations and current != target:
            raise VerificationError("database preflight returned inconsistent schema versions")
        return f"schema={current}, pending={len(pending)}"
    if stage == "db-verify":
        count = result.get("assertionCount")
        if type(count) is not int or not 1 <= count <= 201:
            raise VerificationError("database verification returned an invalid assertion count")
        return f"assertions={count}, custom={count - 1}"
    if stage in ("config", "external"):
        count = result.get("checkCount")
        if type(count) is not int or count < 0:
            raise VerificationError("verifier Job returned an invalid check count")
        outcome = f"declared_checks={count}"
        if role == "worker" and stage == "config" and result.get("assetOutlines") == "accessible":
            outcome += ", asset_outlines=accessible"
        return outcome
    return "dependencies and runtime settings ready"


def check(context, role, stage, pod, target=None, *, rollout=False, allowed_migrations=(), maintenance=False):
    job = None
    try:
        job = create_job(context, role, stage, pod, target, rollout=rollout)
        success = wait_for_job(context, job)
        try:
            operation = "read verifier Job result"
            raw = kubectl(context, operation, "logs", job, f"--limit-bytes={LOG_LIMIT_BYTES}")
            source = parse_object(raw, operation)
        except VerificationError:
            if success:
                raise
            source = None
        evidence = verify_result(source, success, role, stage, allowed_migrations=allowed_migrations, maintenance=maintenance)
    except VerificationError as error:
        location = f" ({job})" if job else ""
        wrapped = VerificationError(f"{role}/{stage}{location}: {error}")
        wrapped.diagnostic = {"check": f"{role}/{stage}", "reason": error.reason or "VERIFIER_FAILED"}
        if job:
            wrapped.diagnostic["job"] = job.removeprefix("job/")
        raise wrapped from None
    print(f"Verified {role}/{stage} ({job}): {evidence}", flush=True)
    return source["result"]


def check_shared_resources(context, workloads):
    service = parse_object(kubectl(context, "read existing API Service", "get", "service/huahuo-api", "-o", "json"), "read API Service")
    selector = workloads["api"]["spec"]["selector"]["matchLabels"]
    spec = service.get("spec", {})
    if (spec.get("type") not in ("ClusterIP", "NodePort") or spec.get("externalIPs")
            or spec.get("selector") != selector or not any(
                port.get("port") == 3000 and port.get("targetPort") == "http"
                for port in spec.get("ports", []))):
        raise VerificationError("existing API Service does not match the API Deployment")
    kubectl(context, "read workload ServiceAccount", "get", "serviceaccount/sa-huahuo-server", "-o", "name")


def check_initial_cluster(context, workloads, *, worker_digest=None):
    check_shared_resources(context, workloads)
    worker = None
    for role in RUNTIME_ROLES:
        source = kubectl(context, "check for existing application Deployment", "get", f"deployment/huahuo-{role}",
                         "--ignore-not-found", "-o", "json")
        if not source.strip():
            continue
        if role != "worker" or not worker_digest:
            raise VerificationError("the first release requires no existing Server Deployments")
        worker = parse_object(source, "read first release worker")
    pods = parse_object(kubectl(context, "check for existing Server Pods", "get", "pods", "-l",
                                "app.kubernetes.io/name=huahuo-server", "-o", "json"), "read Server Pods")["items"]
    if not worker_digest:
        if pods:
            raise VerificationError("existing Server or migration Pods require inspection before a first release")
        return None

    # Resume only the reviewed Worker left by the interrupted first rollout.
    if not worker or not re.fullmatch(r"sha256:[a-f0-9]{64}", worker_digest):
        raise VerificationError("the first release worker and its original digest are required")
    candidate = workloads["worker"]["spec"]
    live = worker["spec"]
    template = live["template"]["spec"]
    expected = candidate["template"]["spec"]
    container, = template["containers"]
    target, = expected["containers"]
    volumes = copy.deepcopy(expected.get("volumes", []))
    for volume in volumes:
        if "configMap" in volume:
            volume["configMap"].setdefault("defaultMode", 0o644)
    image = target["image"].split("@")[0] + "@" + worker_digest
    if (worker["metadata"].get("deletionTimestamp") or not deployment_ready(worker)
            or live["replicas"] != 1 or live["selector"] != candidate["selector"]
            or live["strategy"] != candidate["strategy"] or template.get("initContainers")
            or template.get("volumes", []) != volumes
            or any(template.get(k) != expected.get(k) for k in ("nodeSelector", "serviceAccountName"))
            or any(container.get(k) != target.get(k)
                   for k in ("name", "command", "args", "env", "envFrom", "volumeMounts"))
            or container["image"] != image):
        raise VerificationError("existing worker does not match the prepared first release")
    owned = deployment_pods(context, "worker", worker)
    if (len(pods) != 1 or len(owned) != 1 or owned[0]["metadata"]["uid"] != pods[0]["metadata"]["uid"]
            or owned[0]["metadata"].get("deletionTimestamp") or not pod_uses_image(owned[0], "worker", image)):
        raise VerificationError("unexpected Pods during first release recovery")
    patch_image(context, "worker", worker, target["image"], dry_run=True)
    return worker


def migrate_empty_database(context, workload, target):
    container = workload["spec"]["template"]["spec"]["containers"][0]
    container["command"] = [*target_command("migrate", target, "migrate"), *container["command"][1:]]
    job = submit_job(context, workload)
    if not wait_for_job(context, job, 915):
        raise VerificationError(f"first database migration failed ({job}); inspect before retrying")
    result = parse_object(kubectl(context, "read migration Job result", "logs", job, f"--limit-bytes={LOG_LIMIT_BYTES}"), "read migration result")
    current = result.get("current")
    if (result.get("service") != "migrate" or result.get("status") != "complete"
            or type(current) is not int or not 1 <= current <= 9999
            or result.get("applied") != list(range(1, current + 1))):
        raise VerificationError(f"first database migration did not report a complete fresh history ({job})")
    print(f"Initialized {ENVIRONMENT} database with migrations 1–{current} ({job})", flush=True)


def migrate_existing_database(context, workload, target, history, progress, *, maintenance=False, queue_worker=None):
    workload = copy.deepcopy(workload)
    workload["spec"]["activeDeadlineSeconds"] = JOB_DEADLINE_SECONDS
    container = workload["spec"]["template"]["spec"]["containers"][0]
    pending = history["pending"]
    container["command"] = [*target_command("migrate", target, "migrate-incremental"),
                            *container["command"][1:], json.dumps(pending)]
    if maintenance:
        container["command"].append("maintenance")
        if pending == QUEUE_RESET_VERSIONS:
            container["envFrom"] = [
                {"configMapRef": {"name": "huahuo-config"}},
                {"secretRef": {"name": "huahuo-redis"}},
                *container["envFrom"],
            ]
            if queue_worker is not None:
                names = ("REDIS_QUEUE_URL", "REDIS_KEY_PREFIX")
                overrides = {entry["name"]: entry for entry in queue_worker.get("env", []) if entry["name"] in names}
                has_worker_secret = any(entry.get("secretRef", {}).get("name") == "huahuo-worker-env"
                                        and not entry.get("prefix") for entry in queue_worker.get("envFrom", []))
                if has_worker_secret:
                    for name in names:
                        overrides.setdefault(name, {"name": name, "valueFrom": {"secretKeyRef": {
                            "name": "huahuo-worker-env", "key": name, "optional": True}}})
                container["env"] = [entry for entry in container.get("env", []) if entry["name"] not in overrides]
                container["env"].extend(overrides.values())
    # A dropped response during Job creation cannot prove that no write happened.
    progress["database"] = "started"
    diagnostic = {"check": "migrate/migrate", "reason": "MIGRATION_JOB_FAILED"}
    try:
        job = submit_job(context, workload)
        diagnostic["job"] = job.removeprefix("job/")
        success = wait_for_job(context, job)
        result = parse_object(kubectl(context, "read migration Job result", "logs", job,
                                       f"--limit-bytes={LOG_LIMIT_BYTES}"), "read migration result")
        applied = result.get("applied")
        if (result.get("service") == "migrate" and isinstance(applied, list)
                and all(type(version) is int for version in applied)
                and applied == pending[:len(applied)]):
            if applied:
                progress["lastApplied"] = applied[-1]
            if success and result.get("status") == "complete" and result.get("current") == history["target"] and applied == pending:
                progress["database"] = "complete"
                print(f"Migration Job ({job}) completed; applied={applied}", flush=True)
                return
            if not success:
                if result.get("code") == "RELEASE_DB_PREFLIGHT_FAILED":
                    diagnostic["reason"] = "DATABASE_PREFLIGHT_FAILED"
                if result.get("code") == "RELEASE_MAINTENANCE_WRITERS_ACTIVE":
                    diagnostic["reason"] = "MAINTENANCE_WRITERS_ACTIVE"
                if result.get("code") in ("TEST_QUEUE_RESET_SCOPE_INVALID", "TEST_QUEUE_RESET_FAILED"):
                    diagnostic["reason"] = result["code"]
                failed = result.get("failedVersion")
                if type(failed) is int and len(applied) < len(pending) and failed == pending[len(applied)]:
                    progress["failedVersion"] = failed
                if result.get("code") in ("RELEASE_DB_PREFLIGHT_FAILED", "MIGRATION_SQL_FAILED",
                                          "MIGRATION_FOREIGN_KEYS_FORBIDDEN", "RELEASE_MAINTENANCE_WRITERS_ACTIVE"):
                    progress["database"] = "partial" if applied else "not-written"
        raise VerificationError("migration Job did not finish the reviewed pending list")
    except VerificationError as error:
        if error.reason:
            diagnostic["reason"] = error.reason
        wrapped = VerificationError(f"migrate/migrate: {error}")
        wrapped.diagnostic = diagnostic
        raise wrapped from None


def deploy_first(context, workloads, worker=None):
    for role in RELEASE_ORDER:
        workload = workloads[role]
        image = workload["spec"]["template"]["spec"]["containers"][0]["image"]
        if role == "worker" and worker:
            updated = patch_image(context, role, worker, image)
        else:
            operation = f"create {role} Deployment"
            updated = parse_object(kubectl(context, operation, "create", "-f", "-", "-o", "json",
                                           source=json.dumps(workload)), operation)
        # Use named reads and the same owned-Pod checks as subsequent releases.
        wait_for_rollout(context, role, updated, image, set(), time.monotonic() + ROLLOUT_SECONDS)
    print(f"Created four {ENVIRONMENT} Server Deployments and verified their readiness", flush=True)


def get_deployment(context, role, *, timeout=COMMAND_TIMEOUT_SECONDS):
    operation = f"read {role} Deployment"
    return parse_object(kubectl(context, operation, "get", f"deployment/huahuo-{role}", "-o", "json",
                                timeout=timeout), operation)


def deployment_ready(deployment):
    desired = deployment["spec"]["replicas"]
    status = deployment.get("status", {})
    return (status.get("observedGeneration") == deployment["metadata"]["generation"]
            and all(status.get(key) == desired for key in ("replicas", "updatedReplicas", "availableReplicas")))


def patch_image(context, role, deployment, image, *, dry_run=False, timeout=COMMAND_TIMEOUT_SECONDS):
    metadata = deployment["metadata"]
    image_path = "/spec/template/spec/containers/0/image"
    operations = [
        {"op": "test", "path": "/metadata/uid", "value": metadata["uid"]},
        {"op": "test", "path": "/metadata/generation", "value": metadata["generation"]},
        {"op": "test", "path": "/spec/template/spec/containers/0/name", "value": role},
        {"op": "replace", "path": image_path, "value": image},
    ]
    operation = f"{'dry run image update for' if dry_run else 'update image for'} {role}"
    options = ["--dry-run=server"] if dry_run else []
    updated = parse_object(kubectl(context, operation, "patch", f"deployment/huahuo-{role}", "--type=json",
                                    "--patch", json.dumps(operations), *options, "-o", "json",
                                    timeout=timeout), operation)
    expected_spec = copy.deepcopy(deployment["spec"])
    expected_spec["template"]["spec"]["containers"][0]["image"] = image
    if updated["metadata"]["uid"] != metadata["uid"] or updated["spec"] != expected_spec:
        raise VerificationError(f"{role} image update returned an unexpected Deployment")
    return updated


def prepare_rollout(context, workloads, image, *, roles=RELEASE_ORDER, resume_queue=False):
    check_shared_resources(context, workloads)
    deployments = {}
    pods = {}
    for role in RELEASE_ORDER:
        deployment = get_deployment(context, role)
        spec = deployment["spec"]
        metadata = deployment["metadata"]
        template = spec["template"]["spec"]
        candidate = workloads[role]["spec"]
        architecture = candidate["template"]["spec"]["nodeSelector"]["kubernetes.io/arch"]
        if template.get("nodeSelector", {}).get("kubernetes.io/arch") != architecture:
            raise VerificationError(f"existing {role} scheduling does not match the candidate image architecture")
        containers = template["containers"]
        env = {entry["name"]: entry.get("value") for entry in containers[0]["env"]}
        expected_role = "api-server" if role == "api" else role
        replicas = spec.get("replicas")
        if (deployment["kind"] != "Deployment" or metadata["namespace"] != NAMESPACE
                or metadata["name"] != f"huahuo-{role}" or not metadata["uid"] or metadata.get("deletionTimestamp")
                or type(metadata["generation"]) is not int or type(replicas) is not int
                or replicas < (0 if resume_queue else 1)
                or spec["selector"] != candidate["selector"] or spec["strategy"] != candidate["strategy"]
                or (role == "scheduler" and replicas not in ((0, 1) if resume_queue else (1,)))
                or template["serviceAccountName"] != candidate["template"]["spec"]["serviceAccountName"]
                or template.get("initContainers") or len(containers) != 1 or containers[0]["name"] != role
                or env.get("APP_ENV") != ENVIRONMENT or env.get("SERVICE_ROLE") != expected_role
                or not re.fullmatch(r"[^@\s]+@sha256:[a-f0-9]{64}", containers[0]["image"])
                or (not resume_queue and not deployment_ready(deployment))):
            raise VerificationError(f"existing {role} is not a ready Deployment matching the release controls")
        deployments[role] = deployment
        # An image-only patch preserves the live configuration. Verify against that same configuration.
        pods[role] = {**template, "containers": [{**containers[0], "image": image}]}
    for role in roles:
        patch_image(context, role, deployments[role], image, dry_run=True)
    return deployments, pods


def prepare_runtime_resume(context, workloads, image, digest):
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise VerificationError("invalid initial runtime image digest")
    deployments, pods = prepare_rollout(context, workloads, image)
    previous_image = image.split("@")[0] + "@" + digest
    expected = set()
    for role, deployment in deployments.items():
        live = deployment_pods(context, role, deployment)
        if (len(live) != 1 or deployment["spec"]["replicas"] != 1
                or not pod_uses_image(deployment["spec"]["template"], role, previous_image)
                or not pod_uses_image(live[0], role, previous_image)
                or live[0]["metadata"].get("deletionTimestamp")):
            raise VerificationError(f"unexpected {role} workload during first release recovery")
        expected.add(live[0]["metadata"]["uid"])
    actual = parse_object(kubectl(context, "check for unexpected Server Pods", "get", "pods", "-l",
                                "app.kubernetes.io/name=huahuo-server", "-o", "json"), "read Server Pods")
    if {item["metadata"]["uid"] for item in actual["items"]} != expected:
        raise VerificationError("unexpected Pods during first release recovery")
    return deployments, pods


def controller_uid(resource, kind):
    return next((ref["uid"] for ref in resource["metadata"].get("ownerReferences", [])
                 if ref["kind"] == kind and ref.get("controller") is True), None)


def deployment_pods(context, role, deployment, *, timeout=COMMAND_TIMEOUT_SECONDS):
    labels = deployment["spec"]["selector"]["matchLabels"]
    selector = ",".join(f"{key}={value}" for key, value in sorted(labels.items()))
    operation = f"read {role} ReplicaSets and Pods"
    items = parse_object(kubectl(context, operation, "get", "replicasets,pods", "-l", selector, "-o", "json",
                                timeout=timeout), operation)["items"]
    uid = deployment["metadata"]["uid"]
    replica_sets = {item["metadata"]["uid"] for item in items if item["kind"] == "ReplicaSet"
                    and controller_uid(item, "Deployment") == uid}
    pods = [item for item in items if item["kind"] == "Pod"]
    if any(pod["metadata"]["namespace"] != NAMESPACE or controller_uid(pod, "ReplicaSet") not in replica_sets
           for pod in pods):
        raise VerificationError(f"matching {role} Pod has an unexpected controller or namespace")
    return pods


def pod_uses_image(pod, role, image):
    return any(container["name"] == role and container["image"] == image
               for container in pod["spec"]["containers"])


def remaining_rollout_time(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise VerificationError("ACK rollout deadline expired")
    return min(COMMAND_TIMEOUT_SECONDS, remaining)


def wait_for_rollout(context, role, updated, image, old_uids, deadline):
    expected = updated["metadata"]
    while True:
        deployment = get_deployment(context, role, timeout=remaining_rollout_time(deadline))
        metadata = deployment["metadata"]
        if (metadata["uid"] != expected["uid"] or metadata["generation"] != expected["generation"]
                or not pod_uses_image(deployment["spec"]["template"], role, image)):
            raise VerificationError(f"{role} Deployment changed during rollout")
        progress = deployment.get("status", {})
        if progress.get("observedGeneration") == expected["generation"] and any(
            condition.get("reason") == "ProgressDeadlineExceeded" for condition in progress.get("conditions", [])
        ):
            raise VerificationError(f"{role} Deployment exceeded its progress deadline")
        pods = deployment_pods(context, role, deployment, timeout=remaining_rollout_time(deadline))
        old_count = 0
        ready_count = 0
        for pod in pods:
            pod_meta = pod["metadata"]
            status = pod.get("status", {})
            state = next((container["state"] for container in status.get("containerStatuses", [])
                          if container["name"] == role), {})
            if pod_meta["uid"] in old_uids or not pod_uses_image(pod, role, image):
                old_count += 1
                if "terminated" in state:
                    exit_code = state["terminated"].get("exitCode")
                    if type(exit_code) is not int or exit_code != 0:
                        raise VerificationError(f"old {role} Pod {pod_meta['name']} exited with code {exit_code}")
            elif not pod_meta.get("deletionTimestamp") and "running" in state and any(
                condition["type"] == "Ready" and condition["status"] == "True"
                for condition in status.get("conditions", [])
            ):
                ready_count += 1
        if not old_count and ready_count == deployment["spec"]["replicas"] and deployment_ready(deployment):
            print(f"{role} digest ready; no old {role} Pods remain", flush=True)
            return
        time.sleep(min(2, remaining_rollout_time(deadline)))


def recheck_deployments(context, deployments, deadline):
    for role in RELEASE_ORDER:
        current = get_deployment(context, role, timeout=remaining_rollout_time(deadline))
        expected = deployments[role]["metadata"]
        if any(current["metadata"][key] != expected[key] for key in ("uid", "generation")):
            raise VerificationError(f"{role} Deployment changed after preflight")


def deploy_existing(context, deployments, image, timeout, *, roles=RELEASE_ORDER):
    deadline = time.monotonic() + timeout
    # Reconfirm the dry-run targets before the first patch. Each patch tests identity and generation again.
    recheck_deployments(context, deployments, deadline)
    updated_deployments = dict(deployments)
    for role in roles:
        emit("changing", role)
        deployment = deployments[role]
        old_pods = deployment_pods(context, role, deployment, timeout=remaining_rollout_time(deadline))
        old_uids = {pod["metadata"]["uid"] for pod in old_pods if not pod_uses_image(pod, role, image)}
        updated = deployment
        if not pod_uses_image(deployment["spec"]["template"], role, image):
            updated = patch_image(context, role, deployment, image, timeout=remaining_rollout_time(deadline))
        wait_for_rollout(context, role, updated, image, old_uids, deadline)
        emit("checked", role)
        updated_deployments[role] = updated
    for role in RELEASE_ORDER:
        deployment = get_deployment(context, role, timeout=remaining_rollout_time(deadline))
        expected = updated_deployments[role]["metadata"]
        if (any(deployment["metadata"][key] != expected[key] for key in ("uid", "generation"))
                or not deployment_ready(deployment)):
            raise VerificationError(f"{role} Deployment drifted before release completion")


def migration_versions(value):
    try:
        versions = json.loads(value)
        if (not isinstance(versions, list) or not versions
                or any(type(version) is not int or not 2 <= version <= 9999 for version in versions)
                or versions != list(range(versions[0], versions[-1] + 1))):
            raise ValueError
    except (ValueError, RecursionError):
        raise argparse.ArgumentTypeError("expected contiguous reviewed migration versions") from None
    return versions


def patch_maintenance(context, role, current, replicas, image, *, dry_run=False):
    metadata = current["metadata"]
    spec = current["spec"]
    container = spec["template"]["spec"]["containers"][0]
    image_path = "/spec/template/spec/containers/0/image"
    operations = [
        {"op": "test", "path": "/metadata/uid", "value": metadata["uid"]},
        {"op": "test", "path": "/metadata/generation", "value": metadata["generation"]},
        {"op": "test", "path": "/spec/replicas", "value": spec["replicas"]},
        {"op": "test", "path": image_path, "value": container["image"]},
        {"op": "replace", "path": "/spec/replicas", "value": replicas},
        {"op": "replace", "path": image_path, "value": image},
    ]
    options = ["--dry-run=server"] if dry_run else []
    operation = "check maintenance update" if dry_run else "apply maintenance update"
    updated = parse_object(kubectl(context, operation, "patch", f"deployment/huahuo-{role}", "--type=json",
                                    "--patch", json.dumps(operations), *options, "-o", "json"), operation)
    expected = copy.deepcopy(spec)
    expected["replicas"] = replicas
    expected["template"]["spec"]["containers"][0]["image"] = image
    if updated["metadata"]["uid"] != metadata["uid"] or updated["spec"] != expected:
        raise VerificationError("maintenance patch returned an unexpected workload")
    return updated


def old_image(deployment):
    return deployment["spec"]["template"]["spec"]["containers"][0]["image"]


def pause_roles(context, active, deadline):
    for role in reversed(RELEASE_ORDER):
        if active[role]["spec"]["replicas"]:
            active[role] = patch_maintenance(context, role, active[role], 0, old_image(active[role]))
    for role, expected in active.items():
        while True:
            current = get_deployment(context, role, timeout=remaining_rollout_time(deadline))
            if current["metadata"]["uid"] != expected["metadata"]["uid"] or current["spec"] != expected["spec"]:
                raise VerificationError("maintenance workload changed while draining")
            status = current.get("status", {})
            if (status.get("observedGeneration") == expected["metadata"]["generation"]
                    and status.get("replicas", 0) == 0
                    and not deployment_pods(context, role, current, timeout=remaining_rollout_time(deadline))):
                break
            time.sleep(min(2, remaining_rollout_time(deadline)))


def start_roles(context, active, original, deadline, image=None):
    for role in RELEASE_ORDER:
        target = image or old_image(original[role])
        active[role] = patch_maintenance(context, role, active[role], original[role]["spec"]["replicas"], target)
        wait_for_rollout(context, role, active[role], target, set(), deadline)


def release_maintenance(context, original, workloads, pods, target, history, image, deadline, progress, versions,
                        *, resume_queue=False):
    baseline = versions[0] - 1
    def ledger_matches(state):
        return ((state["current"] == baseline and state["pending"] == versions)
                or (resume_queue and state["current"] == versions[-1] and not state["pending"]))

    if not ledger_matches(history):
        raise VerificationError("maintenance requires the approved database baseline", reason="MIGRATION_SCOPE_CHANGED")
    drain_ms = history.get("drainTimeoutMs")
    if type(drain_ms) is not int or not 600000 <= drain_ms <= 3600000:
        raise VerificationError("maintenance drain budget is invalid", reason="RELEASE_BUDGET_EXHAUSTED")
    drain_seconds = drain_ms / 1000 + 30
    desired = copy.deepcopy(original) if resume_queue else original
    if resume_queue:
        for role in RELEASE_ORDER:
            if original[role]["spec"]["replicas"] == 0:
                desired[role]["spec"]["replicas"] = workloads[role]["spec"]["replicas"]
    for role, deployment in original.items():
        patch_maintenance(context, role, deployment, 0, old_image(deployment), dry_run=True)
        patch_maintenance(context, role, deployment, desired[role]["spec"]["replicas"], image, dry_run=True)
    recheck_deployments(context, original, time.monotonic() + 60)
    jobs_after_pause = len(ROLES) + len(RUNTIME_ROLES) + 2
    if time.time() + drain_seconds + 300 + jobs_after_pause * JOB_WAIT_SECONDS + 120 > deadline:
        raise VerificationError("maintenance has insufficient time to stop, verify and start", reason="RELEASE_BUDGET_EXHAUSTED")
    active = dict(original)
    reset_may_have_started = resume_queue
    try:
        progress["deployments"] = "started"
        pause_roles(context, active, time.monotonic() + drain_seconds)
        progress["deployments"] = "paused"
        history = check(context, "migrate", "db-preflight", pods["migrate"],
                        allowed_migrations=versions, maintenance=True)
        if not ledger_matches(history):
            raise VerificationError("maintenance history changed during drain", reason="MIGRATION_SCOPE_CHANGED")
        reset_may_have_started = versions == QUEUE_RESET_VERSIONS
        if history["pending"]:
            queue_worker = pods["worker"]["containers"][0] if reset_may_have_started else None
            migrate_existing_database(context, workloads["migrate"], target, history, progress,
                                      maintenance=True, queue_worker=queue_worker)
        else:
            progress.update(database="complete", lastApplied=history["current"])
        for role in ROLES:
            check(context, role, "db-verify", pods[role], maintenance=True)
        for role in RUNTIME_ROLES:
            check(context, role, "runtime", pods[role], maintenance=True)
        progress["deployments"] = "started"
        start_roles(context, active, desired, time.monotonic() + 300, image)
        progress["deployments"] = "complete"
    except VerificationError:
        try:
            # PostgreSQL can roll back after the separate Redis cleanup committed.
            if not reset_may_have_started and progress["database"] in ("not-started", "not-written"):
                before = check(context, "migrate", "maintenance-baseline", pods["migrate"],
                               allowed_migrations=versions, maintenance=True)
                if before["current"] == baseline and before["pending"] == versions:
                    start_roles(context, active, original, time.monotonic() + 300)
                    progress["deployments"] = "restored"
            elif progress["deployments"] == "started":
                pause_roles(context, active, time.monotonic() + drain_seconds)
                progress["deployments"] = "paused"
        except VerificationError as recovery:
            print(f"Maintenance requires operator recovery: {recovery}", file=sys.stderr)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--context", required=True, help="Explicit cluster kubeconfig context")
    parser.add_argument("--image", required=True, help="Image pinned by sha256 digest")
    parser.add_argument("--services", nargs="+", choices=("api-server", "worker", "scheduler", "admin", "h5", "web"),
                        help="Reviewed plan services to update; static web services are released by the caller")
    release_mode = parser.add_mutually_exclusive_group()
    release_mode.add_argument("--bootstrap-empty-db", action="store_true", help="Initialize and deploy to an explicitly bound fresh database")
    release_mode.add_argument("--bootstrap-prepared-db", action="store_true",
                             help="Verify a fully migrated production database before its first deployment")
    release_mode.add_argument("--smoke-only", action="store_true", help="Run the authenticated production smoke checks")
    parser.add_argument("--smoke-identity", type=Path, help="Private file containing the dedicated user and workspace IDs")
    release_mode.add_argument("--rollout-existing", action="store_true", help="Verify and update existing Deployments by digest")
    parser.add_argument("--check-external", action="store_true",
                        help="Run the reviewed plan's external checks even when API is not updated")
    parser.add_argument("--automatic-migrations", type=migration_versions,
                        help="Versions declared by a reviewed compatible rollout plan")
    parser.add_argument("--maintenance-migrations", type=migration_versions, help="Versions for an approved test maintenance cutover")
    parser.add_argument("--rollout-timeout", type=int, metavar="SECONDS", help="Total wait for an existing rollout (default and max 3900)")
    parser.add_argument("--rollout-deadline", type=int, metavar="UNIX_TIME", help="Deadline of the caller's release command")
    parser.add_argument("--expected-db-host")
    parser.add_argument("--expected-db-port", type=int)
    parser.add_argument("--expected-database")
    parser.add_argument("--failure-report", type=Path, help="Private path for a short release diagnosis")
    parser.add_argument("--resume-queue-maintenance", action="store_true",
                        help="Resume the approved 0052 maintenance from verified paused test deployments")
    args = parser.parse_args()
    initial = args.bootstrap_empty_db or args.bootstrap_prepared_db
    if (args.bootstrap_prepared_db or args.smoke_only or args.smoke_identity) and ENVIRONMENT != "production":
        parser.error("prepared bootstrap and managed smoke require production")
    if args.smoke_only and not args.smoke_identity:
        parser.error("--smoke-only requires --smoke-identity")
    if not args.context.strip():
        parser.error("--context cannot be empty")
    if args.rollout_timeout is not None and (not args.rollout_existing or not 1 <= args.rollout_timeout <= MAX_ROLLOUT_SECONDS):
        parser.error("--rollout-timeout requires --rollout-existing and must be between 1 and 3900 seconds")
    if args.rollout_deadline is not None and not args.rollout_existing:
        parser.error("--rollout-deadline requires --rollout-existing")
    if args.automatic_migrations and (not args.rollout_existing or args.rollout_deadline is None):
        parser.error("--automatic-migrations requires a bounded existing rollout")
    roles = RELEASE_ORDER
    if args.services is not None:
        if not args.rollout_existing or len(set(args.services)) != len(args.services):
            parser.error("--services requires --rollout-existing and unique services")
        selected = {"api" if service == "api-server" else service for service in args.services}
        roles = tuple(role for role in RELEASE_ORDER if role in selected)
    if args.automatic_migrations and roles != RELEASE_ORDER:
        parser.error("--automatic-migrations requires all database runtime roles")
    maintenance = args.maintenance_migrations is not None
    if args.resume_queue_maintenance and args.maintenance_migrations != QUEUE_RESET_VERSIONS:
        parser.error("queue maintenance recovery requires exactly version 52")
    if maintenance:
        approved_plans = json.loads(Path(__file__).with_name("test-maintenance-plans.json").read_text())
        approved_versions = [[int(name[:4]) for name in plan["migrations"]] for plan in approved_plans.values()]
        if (args.maintenance_migrations not in approved_versions or not args.rollout_existing
                or args.rollout_deadline is None or args.automatic_migrations or roles != RELEASE_ORDER):
            parser.error("maintenance requires approved versions, a bounded existing rollout and all database roles")
    target = None
    if ENVIRONMENT == "production" and maintenance:
        parser.error("test maintenance is unavailable for production")
    if initial or args.rollout_existing:
        if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,252}", args.expected_db_host or "")
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,62}", args.expected_database or "")):
            parser.error("deployment requires an explicit database host and name")
        port = args.expected_db_port if args.expected_db_port is not None else 5432
        if not 1 <= port <= 65535:
            parser.error("database port must be between 1 and 65535")
        target = (args.expected_db_host, port, args.expected_database)
    elif any(value is not None for value in (args.expected_db_host, args.expected_db_port, args.expected_database)):
        parser.error("database target options require bootstrap or --rollout-existing")
    runtime_checks = tuple(role for role in RUNTIME_ROLES if not args.rollout_existing or role in roles)
    verification_roles = (*runtime_checks, "migrate")
    progress = {"database": "not-started", "deployments": "not-started"}
    preflight_started = time.monotonic()
    rollout_timeout = args.rollout_timeout or MAX_ROLLOUT_SECONDS
    try:
        if args.smoke_only:
            production_smoke(args.context, args.image, args.smoke_identity, "smoke")
            return 0
        workloads = {role: read_workload(args.context, role, args.image) for role in ROLES}
        pods = {role: workload["spec"]["template"]["spec"] for role, workload in workloads.items()}
        runtime_digest = os.getenv("HUAHUO_PRODUCTION_BOOTSTRAP_RUNTIME_DIGEST") if args.bootstrap_prepared_db else None
        worker_digest = os.getenv("HUAHUO_PRODUCTION_BOOTSTRAP_WORKER_DIGEST") if args.bootstrap_prepared_db else None
        if runtime_digest and worker_digest:
            raise VerificationError("ambiguous first release recovery target")
        if runtime_digest:
            deployments, live_pods = prepare_runtime_resume(args.context, workloads, args.image, runtime_digest)
            pods.update(live_pods)
        elif initial:
            worker = check_initial_cluster(args.context, workloads, worker_digest=worker_digest)
        if args.rollout_existing:
            deployments, live_pods = prepare_rollout(args.context, workloads, args.image, roles=roles,
                                                     resume_queue=args.resume_queue_maintenance)
            pods.update(live_pods)
        for role in verification_roles:
            check(args.context, role, "config", pods[role], target,
                  rollout=args.rollout_existing or args.bootstrap_prepared_db, maintenance=maintenance)
        if not args.bootstrap_empty_db:
            history = check(args.context, "migrate", "db-preflight", pods["migrate"],
                            allowed_migrations=args.maintenance_migrations or args.automatic_migrations or (),
                            maintenance=maintenance)
        if args.check_external or "api" in runtime_checks:
            check(args.context, "api", "external", pods["api"], maintenance=maintenance)
        if maintenance:
            release_maintenance(args.context, deployments, workloads, pods, target, history, args.image,
                                args.rollout_deadline, progress, args.maintenance_migrations,
                                resume_queue=args.resume_queue_maintenance)
            return 0
        migration_started = time.monotonic()
        if args.bootstrap_empty_db:
            progress["database"] = "started"
            migrate_empty_database(args.context, workloads["migrate"], target)
            progress["database"] = "complete"
            check(args.context, "migrate", "db-preflight", pods["migrate"])
        if args.automatic_migrations:
            if time.time() + rollout_timeout + 2 * JOB_WAIT_SECONDS + 60 > args.rollout_deadline:
                error = VerificationError("not enough command time remains for migration and rollout")
                error.diagnostic = {"check": "migrate/migrate", "reason": "RELEASE_BUDGET_EXHAUSTED"}
                raise error
            recheck_deployments(args.context, deployments, time.monotonic() + 60)
            if history.get("pending"):
                emit("migration")
            migrate_existing_database(args.context, workloads["migrate"], target, history, progress)
            check(args.context, "migrate", "db-preflight", pods["migrate"])
        verification_started = time.monotonic()
        emit("verification")
        for role in verification_roles:
            check(args.context, role, "db-verify", pods[role])
        for role in runtime_checks:
            check(args.context, role, "runtime", pods[role])
        if args.smoke_identity:
            production_smoke(args.context, args.image, args.smoke_identity, "smoke-preflight")
        if initial:
            progress["deployments"] = "started"
            if runtime_digest:
                deploy_existing(args.context, deployments, args.image, rollout_timeout)
            else:
                deploy_first(args.context, workloads, worker)
            progress["deployments"] = "complete"
        if args.rollout_existing:
            if args.rollout_deadline is not None and time.time() + rollout_timeout + 60 > args.rollout_deadline:
                error = VerificationError("not enough command time remains for the rollout and gateway check")
                error.diagnostic = {"reason": "RELEASE_BUDGET_EXHAUSTED"}
                raise error
            try:
                progress["deployments"] = "started"
                rollout_started = time.monotonic()
                deploy_existing(args.context, deployments, args.image, rollout_timeout, roles=roles)
                progress["deployments"] = "complete"
                progress["timings"] = {
                    "preflight": round(migration_started - preflight_started),
                    "migration": round(verification_started - migration_started),
                    "verification": round(rollout_started - verification_started),
                    "rollout": round(time.monotonic() - rollout_started),
                }
            except VerificationError as error:
                error.diagnostic = {"reason": "ROLLOUT_FAILED"}
                raise
    except VerificationError as error:
        print(f"verify-candidate: {error}", file=sys.stderr)
        progress.update(error.diagnostic or ({"reason": error.reason} if error.reason else {}))
        return 1
    except (KeyError, TypeError, IndexError, AttributeError):
        print("verify-candidate: unexpected Kubernetes resource shape", file=sys.stderr)
        return 1
    finally:
        if args.failure_report is not None:
            args.failure_report.write_text(json.dumps(progress), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
