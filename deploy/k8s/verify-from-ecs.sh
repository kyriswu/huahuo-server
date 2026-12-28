#!/usr/bin/env bash
set -euo pipefail
umask 077
started_at=$(date +%s)

if [[ $# -lt 1 || $# -gt 2 || ! "$1" =~ ^[a-f0-9]{40}(\.[1-9][0-9]{0,15})?$ || ( $# == 2 && "$2" != --rollout ) ]]; then
  printf '%s\n' 'Usage: bash verify-from-ecs.sh COMMIT_SHA [--rollout]' >&2
  exit 2
fi

sha=${1%%.*}
approval=
if [[ "$1" != "$sha" ]]; then
  [[ "${HUAHUO_RELEASE_ENVIRONMENT:-test}" == test ]] || exit 2
  [[ "${2:-}" == --rollout ]] || exit 2
  approval=${1#*.}
  if [[ "${HUAHUO_TEST_CONTROL_RUN:-}" != "$approval" ]]; then
    exec bash "$(dirname -- "${BASH_SOURCE[0]}")/run-reviewed-control.sh" "$@"
  fi
fi
digest=
result=passed
stage=setup
failure_report=
deployment_details=null
previous_queue_code=
queue_baseline=null
rollout=${2:-}
progress_pid=
registry_config=
managed_smoke=false
exec 3>&1
report() {
  local status=$?
  local detail
  trap - EXIT
  if [[ -n "$registry_config" ]]; then rm -rf -- "$registry_config"; fi
  if [[ -n "$progress_pid" ]]; then finish_release_progress "$status"; fi
  if ((status == 0)); then
    if [[ -z "$failure_report" ]] || ! detail=$(jq -ce \
        --arg sha "$sha" --arg status "$result" --arg digest "$digest" \
        '{version:1,sha:$sha,status:$status,digest:$digest} + {database,deployments,lastApplied} | with_entries(select(.value != null))' "$failure_report"); then
      printf -v detail '{"version":1,"sha":"%s","status":"%s","digest":"%s"}' "$sha" "$result" "$digest"
    fi
    jq -c --argjson deployment "$deployment_details" --arg previousQueueCode "$previous_queue_code" '
      (if $deployment == null then . else . + {deployment:$deployment} end)
      | if $previousQueueCode == "" then . else . + {previousQueueCode:$previousQueueCode} end' <<<"$detail" >&3
  else
    if [[ -z "$failure_report" ]] || ! detail=$(jq -ce \
        --arg sha "$sha" --arg stage "$stage" \
        '{version:1,sha:$sha,status:"failed",stage:$stage} + {check,reason,job,database,deployments,lastApplied,failedVersion} | with_entries(select(.value != null))' "$failure_report"); then
      printf -v detail '{"version":1,"sha":"%s","status":"failed","stage":"%s"}' "$sha" "$stage"
    fi
    jq -c --arg previousQueueCode "$previous_queue_code" --argjson queueBaseline "$queue_baseline" '
      (if $previousQueueCode == "" then . else . + {previousQueueCode:$previousQueueCode} end)
      | if $queueBaseline == null then . else . + {queueBaseline:$queueBaseline} end' <<<"$detail" >&3
  fi
  if [[ -n "$failure_report" ]]; then rm -f -- "$failure_report"; fi
  exit "$status"
}
trap report EXIT

environment=${HUAHUO_RELEASE_ENVIRONMENT:-test}
case "$environment" in
  test)
    state_dir=${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}
    source_dir=${HUAHUO_TEST_SOURCE_CHECKOUT:?Set the dedicated Server Git checkout}
    repository=${HUAHUO_TEST_ACR_REPOSITORY:?Set the authorized ACR VPC repository}
    context=${HUAHUO_TEST_ACK_CONTEXT:?Set the test ACK kubeconfig context}
    cluster=c9a2fc630daa742ee85b5d0e2e7bbbaac
    branch=test
    gateway_host=test-api.hzkeyouxiang.cn
    h5_host=h5-test.hzkeyouxiang.cn
    bootstrap=${HUAHUO_TEST_ACK_BOOTSTRAP_EMPTY_DB:-false}
    build_platform=${HUAHUO_TEST_BUILD_PLATFORM:-}
    smoke_env=${HUAHUO_TEST_ACK_SMOKE_ENV:-}
    ;;
  production)
    [[ -z "$approval" && "$sha" == "${HUAHUO_PRODUCTION_CONTROL_SHA:?}" && "${HUAHUO_PRODUCTION_CONTROL_RUN:?}" =~ ^[1-9][0-9]{0,15}$ ]] || exit 1
    state_dir=/var/lib/huahuo-production-ack
    source_dir=/opt/huahuo-server
    repository=${HUAHUO_PRODUCTION_ACR_REPOSITORY:?}
    context=huahuo-server-production
    cluster=${HUAHUO_PRODUCTION_ACK_CLUSTER_ID:?}
    branch=main
    gateway_host=api.huahuoai.net
    h5_host=h5.huahuoai.net
    bootstrap=false
    if [[ -z "$rollout" ]]; then
      [[ "$sha" == "${HUAHUO_PRODUCTION_BOOTSTRAP_SHA:?}" ]] || exit 1
      bootstrap=true
    fi
    [[ ! -e "$state_dir/maintenance-pending.json" && ! -L "$state_dir" ]] || exit 1
    [[ -z "${HUAHUO_TEST_CONTROL_RUN:-}" && -z "${HUAHUO_TEST_CONTROL_SHA:-}" ]] || exit 1
    [[ "$repository" != "${HUAHUO_TEST_ACR_REPOSITORY:-}" && -z "${HUAHUO_TEST_ACK_NODE_IMAGE:-}" ]] || exit 1
    build_platform=linux/arm64
    smoke_env=${HUAHUO_PRODUCTION_ACK_SMOKE_ENV:?}
    [[ -f "$smoke_env" && -r "$smoke_env" && ! -L "$smoke_env" && "$smoke_env" != "${HUAHUO_TEST_ACK_SMOKE_ENV:-}" ]] || exit 1
    ;;
  *) exit 1 ;;
esac
mkdir -p -- "$state_dir"
log_file=$(mktemp "$state_dir/verify.$sha.XXXXXX")
exec >>"$log_file" 2>&1

control_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$control_dir/release-progress.sh"
if [[ ! "$repository" =~ ^huahuoai-docker-hub-registry-vpc\.cn-beijing\.cr\.aliyuncs\.com/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$ ]]; then
  stage=registry
  printf '%s\n' 'The release requires the Beijing ACR VPC registry and a namespace/repository path.' >&2
  exit 1
fi

exec 9>"$state_dir/verify.lock"
flock -n 9

verification_args=(--context "$context")
db_target() {
  if [[ "$environment" == production ]]; then
    verification_args+=(--expected-db-host "${HUAHUO_PRODUCTION_DB_HOST:?}"
      --expected-db-port "${HUAHUO_PRODUCTION_DB_PORT:-5432}" --expected-database "${HUAHUO_PRODUCTION_DATABASE:?}")
    return
  fi
  verification_args+=(--expected-db-host "${HUAHUO_TEST_ACK_EXPECTED_DB_HOST:?Set the designated test database host}"
    --expected-db-port "${HUAHUO_TEST_ACK_EXPECTED_DB_PORT:-5432}"
    --expected-database "${HUAHUO_TEST_ACK_EXPECTED_DATABASE:?Set the designated test database name}")
}
case "$bootstrap" in
  false) ;;
  true)
    if [[ -n "$rollout" || -e "$state_dir/first-release.json" || -e "$state_dir/last-release.json" ]]; then
      printf '%s\n' 'The first ACK release is already recorded.'
      exit 1
    fi
    if [[ "$environment" == production && "${HUAHUO_PRODUCTION_DB_PREPARED:-false}" == true ]]; then
      verification_args+=(--bootstrap-prepared-db)
    else
      verification_args+=(--bootstrap-empty-db)
    fi
    db_target
    ;;
  *) printf '%s\n' 'The ACK bootstrap setting must be true or false.'; exit 1 ;;
esac

# The fixed caller has verified successful push CI for the selected branch.
# Recheck the tip on the build host and use only the committed Git archive.
verify_branch_tip() {
  if [[ "$environment" == production ]]; then
    curl --disable --noproxy '*' --proto '=https' -fsS --max-time 12 --max-filesize 2000000 \
      https://api.github.com/repos/kyriswu/huahuo-server/git/ref/heads/main |
      jq -e --arg sha "$sha" '.ref=="refs/heads/main" and .object.type=="commit" and .object.sha==$sha' >/dev/null
    return
  fi
  git -C "$source_dir" fetch --quiet --no-tags origin "refs/heads/$branch"
  if [[ "$(git -C "$source_dir" rev-parse --verify FETCH_HEAD)" != "$sha" ]]; then
    printf '%s\n' 'The requested candidate is no longer the branch tip.'
    exit 1
  fi
}
stage=source
if [[ -n "$approval" ]]; then
  # GitHub records the protected control revision and the exact confirmed candidate.
  control_sha=$(git -C "$source_dir" ls-remote --exit-code origin refs/heads/main | cut -f1)
  run_title=$(curl --noproxy '*' -fsS --max-time 12 "https://api.github.com/repos/kyriswu/huahuo-server/actions/runs/$approval" |
    jq -er --arg control "$control_sha" --arg id "$approval" '
      select(
      (.id|tostring)==$id and .run_attempt==1 and .status=="in_progress" and .event=="workflow_dispatch"
      and .path==".github/workflows/test-server-release.yml" and .head_branch=="main" and .head_sha==$control
      and .repository.id==1415659399 and .head_repository.id==1415659399
      and .actor.id==5120703 and .triggering_actor.id==5120703) | .display_title')
  [[ "$run_title" == "Test ACK maintenance $sha" ]] || exit 1
fi
verify_branch_tip
if [[ -n "$approval" ]]; then
  curl --noproxy '*' -fsS --max-time 12 \
    "https://api.github.com/repos/kyriswu/huahuo-server/actions/workflows/release-smoke-check.yml/runs?branch=test&event=push&status=success&head_sha=$sha&per_page=10" |
    jq -e --arg sha "$sha" 'any(.workflow_runs[]; .head_sha==$sha and .head_branch=="test"
      and .event=="push" and .status=="completed" and .conclusion=="success" and .head_repository.id==1415659399
      and .path==".github/workflows/release-smoke-check.yml")' >/dev/null
  mkdir -- "$state_dir/maintenance-$approval"
fi

# The saved Cloud Assistant command loads this protected-main entry. Refresh
# before the first cluster call, including voiceprint and H5 handoffs.
stage=credentials
credentials_dir="$state_dir/credentials"
if [[ -e "$credentials_dir" || -L "$credentials_dir" ]]; then
  [[ -d "$credentials_dir" && ! -L "$credentials_dir" && -O "$credentials_dir" ]] || exit 1
else
  mkdir -m 0700 -- "$credentials_dir"
fi
chmod 0700 "$credentials_dir"
export KUBECONFIG="$credentials_dir/$environment-kubeconfig"
if [[ "$environment" == production ]]; then
  registry_config=$(mktemp -d "$state_dir/registry.XXXXXXXX")
  export DOCKER_CONFIG="$registry_config"
fi
if ! credential_result=$(bash "$control_dir/refresh-test-credentials.sh" cn-beijing \
    "$cluster" "$KUBECONFIG" "$context" 2>&1); then
  reason=CREDENTIAL_REFRESH_FAILED
  if [[ "$credential_result" =~ ^TEST_ACK_CREDENTIAL_[A-Z_]+$ ]]; then reason=${credential_result#TEST_ACK_}; fi
  failure_report=$(mktemp "$state_dir/credential-failure.XXXXXX")
  jq -n --arg reason "$reason" '{reason:$reason}' >"$failure_report"
  exit 1
fi
[[ "$credential_result" == TEST_ACK_CREDENTIAL_REFRESHED ]]
stage=source

if [[ "$rollout" == --rollout && "$environment" == test ]]; then
  scope=$(python3 -I "$control_dir/test-release-scope.py" "$source_dir" "$sha")
  if [[ -n "${HUAHUO_TEST_CONTROL_LANE:-}" && "$scope" != "$HUAHUO_TEST_CONTROL_LANE" ]]; then
    # A voiceprint merge may also carry an older unshipped Server plan. The
    # protected job selected it from the cumulative diff; prepare checks the live base again.
    [[ "$scope" == voiceprint && "$HUAHUO_TEST_CONTROL_LANE" == server && -z "$approval" ]] || exit 1
    scope=server
  fi
  case "$scope" in
    voiceprint)
      # This script and the voiceprint entry point came from the same protected main archive.
      curl --noproxy '*' -fsS --max-time 12 \
        "https://api.github.com/repos/kyriswu/huahuo-server/actions/runs?branch=test&event=push&head_sha=$sha&per_page=100" |
        jq -e --arg sha "$sha" '
          (.total_count == (.workflow_runs | length)) and
          (.workflow_runs | map(select(.path==".github/workflows/voiceprint-ci.yml" and .head_sha==$sha and .id>0 and
            .head_branch=="test" and .event=="push" and .head_repository.full_name=="kyriswu/huahuo-server"))
           | max_by(.id) | .status=="completed" and .conclusion=="success")' >/dev/null
      exec bash "$control_dir/voiceprint/release-from-node01.sh" "$sha" >&3
      ;;
    server)
      if [[ -z "$approval" ]]; then start_release_progress "$state_dir" "$control_dir" "$sha"; fi
      ;;
    *) printf '%s\n' 'Mixed voiceprint and Server changes require a reviewed Server plan.'; exit 1 ;;
  esac
fi

gateway=https://$gateway_host
gateway_smoke() {
  local path response status
  for path in live ready; do
    curl --silent --show-error --fail --max-time 5 --noproxy '*' \
      --resolve "$gateway_host:443:127.0.0.1" "$gateway/health/$path" |
      jq -se --arg status "$path" 'length==1 and (.[0] | .success==true and .data.service=="api-server" and .data.status==$status)' >/dev/null
  done
  response=$(mktemp "$state_dir/anonymous.XXXXXX")
  status=$(curl --silent --show-error --max-time 5 --noproxy '*' \
    --resolve "$gateway_host:443:127.0.0.1" -o "$response" -w '%{http_code}' "$gateway/api/v1/me/status") || status=000
  if [[ "$status" != 401 ]] || ! jq -se 'length==1 and (.[0] | .success==false and .error.code=="UNAUTHORIZED")' "$response" >/dev/null; then
    rm -f -- "$response"
    printf '%s\n' 'The gateway did not reject an anonymous request as expected.' >&2
    return 1
  fi
  rm -f -- "$response"
}

read_release_deployments() {
  local expected_digests="$1"
  local deployment_names=()
  read -r -a deployment_names <<<"$(jq -r 'keys | map("huahuo-" + .) | join(" ")' <<<"$expected_digests")"
  kubectl --context "$context" --namespace ns-applications --request-timeout=8s \
    get deployment "${deployment_names[@]}" -o json
}

deployment_matches() {
  local expected_digests="$1"
  shift
  if [[ "$check_h5" == false && "$environment" == test ]]; then set -- "$@" --allow-unready-h5; fi
  read_release_deployments "$expected_digests" |
    python3 -I "$control_dir/release-state.py" matches --digests "$expected_digests" --repository "$repository" "$@"
}

check_maintenance_public() {
  bash "$control_dir/check-test-public.sh" api
  if [[ "$1" == true ]]; then bash "$control_dir/check-test-public.sh" h5; fi
}

with_h5=false
if git -C "$source_dir" cat-file -e "$sha:src/entrypoints/h5.ts" 2>/dev/null; then with_h5=true; fi
update_h5=$with_h5
check_h5=$with_h5
with_web=false
if git -C "$source_dir" cat-file -e "$sha:src/entrypoints/web.ts" 2>/dev/null; then with_web=true; fi
update_web=$with_web
prepared_state=

if [[ -n "$rollout" ]]; then
  stage=baseline
  queue_incident=false
  if [[ -n "$approval" ]] && git -C "$source_dir" show "$sha:scripts/release/plan.json" |
    jq -e '.id == "worker-queue-isolation" and .database.migrations == ["0052_isolate_worker_queues.sql"]' >/dev/null; then
    queue_incident=true
    # Read only the allowlisted code from the specific failed 0052 job.
    previous_queue_code=$(kubectl --context "$context" --namespace ns-applications --request-timeout=8s \
      logs job/huahuo-migrate-4twml --limit-bytes=4096 2>/dev/null |
      jq -ser '[.[] | select(.service=="migrate" and .failedVersion==52) | .code |
        select(IN("TEST_QUEUE_RESET_SCOPE_INVALID", "TEST_QUEUE_RESET_FAILED", "MIGRATION_SQL_FAILED"))] | last // empty' || true)
  fi
  last_release=$state_dir/last-release.json
  if [[ ! -e "$last_release" ]]; then last_release=$state_dir/first-release.json; fi
  # Older control revisions staged a verified cutover before business feedback.
  # Only adopt it for a candidate based on that deployment, with the live roles checked below.
  legacy_pending=$state_dir/maintenance-pending.json
  if [[ -e "$legacy_pending" || -L "$legacy_pending" ]]; then
    [[ -f "$legacy_pending" && ! -L "$legacy_pending" && -O "$legacy_pending" ]] || exit 1
    legacy_sha=$(jq -ser 'select(length==1) | .[0] | select(.version==1 and .status=="deployed"
      and (.maintenanceRun|test("^[1-9][0-9]{0,15}$"))
      and (.digest as $d | .roleDigests | [.worker,.scheduler,.api,.admin] | all(.==$d)))
      | .sha | select(test("^[a-f0-9]{40}$"))' "$legacy_pending")
    previous_sha=$(jq -ser 'select(length==1) | .[0] | select(.status=="deployed") | .sha | select(test("^[a-f0-9]{40}$"))' "$last_release")
    git -C "$source_dir" show "$legacy_sha:scripts/release/plan.json" |
      jq -se --arg base "$previous_sha" 'length==1 and (.[0] | .id=="20261210-independent-membership-redemption" and .baseRevision==$base)' >/dev/null
    last_release=$legacy_pending
  fi
  deployed_sha=$(jq -er 'select(.status=="deployed") | .sha | select(test("^[a-f0-9]{40}$"))' "$last_release")
  had_h5=false
  if git -C "$source_dir" cat-file -e "$deployed_sha:src/entrypoints/h5.ts" 2>/dev/null; then had_h5=true; fi
  had_web=false
  if git -C "$source_dir" cat-file -e "$deployed_sha:src/entrypoints/web.ts" 2>/dev/null; then had_web=true; fi
  selection_args=()
  if [[ -n "$approval" ]]; then selection_args+=(--maintenance); fi
  prepared_state=$(git -C "$source_dir" show "$sha:scripts/release/plan.json" |
    python3 -I "$control_dir/release-state.py" prepare --state "$last_release" --sha "$sha" \
      --has-h5 "$with_h5" --had-h5 "$had_h5" --has-web "$with_web" --had-web "$had_web" "${selection_args[@]}")
  baseline_digests=$(jq -c '.roleDigests' <<<"$prepared_state")
  read -r -a selected_services <<<"$(jq -r '.services | join(" ")' <<<"$prepared_state")"
  release_progress services "${selected_services[@]/api-server/api}"
  update_web=$(jq -r '.services | index("web") != null' <<<"$prepared_state")
  update_h5=$(jq -r '.services | index("h5") != null' <<<"$prepared_state")
  if [[ "$environment" == test && "$with_h5" == true && -z "$approval" ]]; then
    check_h5=$(jq -r '.services | any(. == "h5" or . == "api-server")' <<<"$prepared_state")
  fi
  resume_queue_maintenance=false
  baseline_flags=()
  if ! deployment_matches "$baseline_digests"; then
    if [[ "$queue_incident" == true ]] && deployment_matches "$baseline_digests" --paused-runtime; then
      resume_queue_maintenance=true
      baseline_flags+=(--paused-runtime)
    else
      if [[ "$queue_incident" == true ]]; then
        queue_baseline=$(read_release_deployments "$baseline_digests" |
          jq -c --argjson digests "$baseline_digests" --arg repository "$repository" '
            [.items[] | (.metadata.name | ltrimstr("huahuo-")) as $role | select($digests[$role] != null)
             | {role:$role, replicas:.spec.replicas,
                oldImage:(.spec.template.spec.containers[0].image == ($repository + "@" + $digests[$role]))}]') || queue_baseline=null
      fi
      printf '%s\n' 'Reconcile the actual Deployments with the last successful ACK release first.' >&2
      exit 1
    fi
  fi
  stage=setup
  db_target
  stage=gateway-preflight
  if [[ "$resume_queue_maintenance" == false ]]; then
    gateway_smoke
    if [[ -n "$approval" || "$last_release" == "$legacy_pending" ]]; then
      check_maintenance_public "$had_h5"
    fi
  fi
  if [[ "$last_release" == "$legacy_pending" ]]; then
    stage=record
    mv -- "$legacy_pending" "$state_dir/last-release.json"
  elif [[ "$sha" == "$deployed_sha" && -z "$approval" ]]; then
    # The live role digests and the required gateway checks just passed.
    # Never rebuild or replay SQL to recover a missing Actions receipt.
    digest=$(jq -er '.digest | select(test("^sha256:[a-f0-9]{64}$"))' "$last_release")
    if [[ "$environment" == production ]]; then
      deployment_details=$(jq -ce '.deployment | select(.services | length > 0)' "$last_release")
    fi
    result=deployed
    release_progress verified
    exit 0
  fi
  h5_reserve=0
  if [[ "$update_h5" == true ]]; then h5_reserve=360; fi
  if [[ "$update_web" == true ]]; then h5_reserve=$((h5_reserve + 360)); fi
  verification_args+=(--rollout-existing --rollout-deadline "$((started_at + 5100 - h5_reserve))" \
    --services "${selected_services[@]}")
  if jq -e '.checkExternal == true' <<<"$prepared_state" >/dev/null; then
    verification_args+=(--check-external)
  fi
  automatic_migrations=$(jq -c '.automaticMigrations' <<<"$prepared_state")
  if [[ "$automatic_migrations" != '[]' ]]; then
    verification_args+=(--automatic-migrations "$automatic_migrations")
  fi
  if [[ -n "$approval" ]]; then
    maintenance_migrations=$(jq -ec '.maintenanceMigrations' <<<"$prepared_state")
    verification_args+=(--maintenance-migrations "$maintenance_migrations" --rollout-timeout 300)
    if [[ "$resume_queue_maintenance" == true ]]; then verification_args+=(--resume-queue-maintenance); fi
  fi
fi

cd -- "$source_dir"
stage=build
release_progress building
build_started=$SECONDS
image=$(bash "$control_dir/build-and-push.sh" "$sha" "$repository" "$build_platform")
build_seconds=$((SECONDS - build_started))
digest=${image##*@}
if [[ "$image" != "$repository@$digest" || ! "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  printf '%s\n' 'Build did not return an immutable digest for the configured repository.'
  exit 1
fi
printf 'Candidate %s -> %s\n' "$sha" "$digest"
if [[ "$bootstrap" == true || -n "$rollout" ]]; then
  stage=source
  verify_branch_tip
fi
if [[ -n "$rollout" ]]; then
  stage=baseline
  deployment_matches "$baseline_digests" "${baseline_flags[@]}"
fi
if [[ "$environment" == production ]]; then
  stage=gateway-preflight
  if [[ "${HUAHUO_PRODUCTION_MANAGED_SMOKE:-false}" == true ]]; then
    managed_smoke=true
    verification_args+=(--smoke-identity "$smoke_env")
  else
    docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
      --env-file "$smoke_env" --env "SMOKE_BASE_URL=$gateway" \
      --mount "type=bind,src=$control_dir/../../scripts/release/smoke.mjs,dst=/tmp/release-smoke.mjs,readonly" \
      "$image" node --input-type=module -e 'import {readSmokeConfig} from "/tmp/release-smoke.mjs"; readSmokeConfig()'
  fi
fi
if [[ "$update_h5" == true ]]; then
  stage=h5-preflight
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --env "APP_ENV=$environment" --env SERVICE_ROLE=h5 --env HOST=0.0.0.0 --env PORT=3000 \
    --env "H5_PUBLIC_BASE_URL=https://$h5_host" \
    "$image" node --input-type=module -e '
      import {access} from "node:fs/promises";
      import {loadH5Config} from "./dist/config/h5.js";
      const config = loadH5Config();
      if (config.publicBaseUrl !== process.env.H5_PUBLIC_BASE_URL || config.port !== 3000) throw new Error("H5_CONFIG_INVALID");
      await access("dist/h5-ui/index.html");'
  python3 "$control_dir/release-h5.py" --context "$context" --image "$image" --check-only
fi
if [[ "$update_web" == true ]]; then
  stage=web-preflight
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    "$image" node --input-type=module -e 'import { buildWebServer } from "./dist/apps/web.js"; const app = await buildWebServer({logger:false}); const response = await app.inject("/health/ready"); if (response.statusCode !== 200 || response.json().data.service !== "huahuo-web") throw new Error("WEB_CONFIG_INVALID"); await app.close();'
  python3 "$control_dir/release-h5.py" --role web --context "$context" --image "$image" --check-only
fi
stage=verify
release_progress configuration
failure_report=$(mktemp "$state_dir/verify-failure.XXXXXX")
deployment_started_at=$(date +%s)
python3 "$control_dir/verify-candidate.py" "${verification_args[@]}" --image "$image" --failure-report "$failure_report"
post_verify_started=$SECONDS
if [[ -n "$approval" ]]; then
  maintenance_target=$(jq -e '.[-1]' <<<"$maintenance_migrations")
  jq -se --argjson target "$maintenance_target" \
    'length == 1 and (.[0] | .database == "complete" and .deployments == "complete" and .lastApplied == $target)' \
    "$failure_report" >/dev/null
fi
if [[ -n "$rollout" || "$environment" == production ]]; then
  stage=gateway-smoke
  release_progress gateway
  gateway_smoke
  if [[ "$managed_smoke" == true ]]; then
    python3 "$control_dir/verify-candidate.py" --context "$context" --image "$image" \
      --smoke-only --smoke-identity "$smoke_env"
  elif [[ -z "$approval" && -n "$smoke_env" ]]; then
    docker run --rm --network host --add-host "$gateway_host:127.0.0.1" \
      --env-file "$smoke_env" --env "SMOKE_BASE_URL=$gateway" \
      --mount "type=bind,src=$control_dir/../../scripts/release/smoke.mjs,dst=/tmp/release-smoke.mjs,readonly" \
      "$image" node /tmp/release-smoke.mjs
  fi
fi
if [[ "$update_h5" == true && ( "$bootstrap" == true || -n "$rollout" ) ]]; then
    stage=h5-rollout
    release_progress changing h5
    python3 "$control_dir/release-h5.py" --context "$context" --image "$image"
fi
if [[ "$check_h5" == true && ( "$bootstrap" == true || -n "$rollout" ) ]]; then
    stage=h5-smoke
    curl --noproxy '*' --resolve "$h5_host:443:127.0.0.1" -fsS --max-time 8 \
      "https://$h5_host/health/ready" |
      jq -e '.success==true and .data.service=="h5" and .data.status=="ready"' >/dev/null
    if [[ "$update_h5" == true ]]; then release_progress checked h5; fi
fi

if [[ "$update_web" == true && ( "$bootstrap" == true || -n "$rollout" ) ]]; then
  stage=web-rollout
  release_progress changing web
  python3 "$control_dir/release-h5.py" --role web --context "$context" --image "$image"
  if [[ "$environment" == production ]]; then
    for web_host in huahuoai.net www.huahuoai.net; do
      curl --noproxy '*' --resolve "$web_host:443:127.0.0.1" -fsS --max-time 8 \
        "https://$web_host/health/ready" |
        jq -e '.success==true and .data.service=="huahuo-web" and .data.status=="ready"' >/dev/null
    done
  fi
  release_progress checked web
fi

if [[ "$bootstrap" == true || -n "$rollout" ]]; then
  if [[ -n "$approval" ]]; then
    stage=public-smoke
    check_maintenance_public "$with_h5"
  fi
  stage=record
  release_progress receipt
  record_name=first-release.json
  if [[ -n "$rollout" ]]; then record_name=last-release.json; fi
  if [[ -n "$rollout" ]]; then
    release_record_json=$(python3 -I "$control_dir/release-state.py" record --sha "$sha" --digest "$digest" <<<"$prepared_state")
  else
    release_record_json=$(python3 -I "$control_dir/release-state.py" initial --sha "$sha" --digest "$digest" --has-h5 "$with_h5" --has-web "$with_web")
  fi
  deployment_matches "$(jq -c '.roleDigests' <<<"$release_record_json")"
  # Timings are optional evidence, never a prerequisite for writing the actual release.
  timings=null
  if [[ -z "$approval" && -n "$rollout" ]]; then
    timings=$(jq -ce --argjson build "$build_seconds" --argjson post "$((SECONDS - post_verify_started))" '
      .timings | select(type == "object")
      | select(keys == ["migration","preflight","rollout","verification"])
      | . + {build:$build,post:$post}
      | select(all(.[]; type=="number" and floor==. and .>=0 and .<=5100))' "$failure_report" 2>/dev/null) || timings=null
  fi
  # Use names supported by jq 1.6. Optional card data must not block the release record.
  if ! deployment_details=$(jq -c --argjson started_at "$deployment_started_at" --argjson finished_at "$(date +%s)" --argjson timings "$timings" '
    if $finished_at >= $started_at then
      {startedAt:$started_at,finishedAt:$finished_at,services:.updatedRoles}
      | if $timings == null then . else . + {timings:$timings} end
    else null end' <<<"$release_record_json"); then
    deployment_details=null
  fi
  release_record=$(mktemp "$state_dir/release.$sha.XXXXXX")
  jq -c --arg run "$approval" --arg control "${HUAHUO_PRODUCTION_CONTROL_SHA:-${HUAHUO_TEST_CONTROL_SHA:-}}" --arg run_id "${HUAHUO_PRODUCTION_CONTROL_RUN:-${HUAHUO_TEST_CONTROL_RUN:-}}" \
    --argjson deployment "$deployment_details" '
    if $deployment == null then . else . + {deployment:$deployment} end
    | if $control=="" then . else . + {controlSha:$control,runId:$run_id} end
    | if $run=="" then . else . + {maintenanceRun:$run} end' \
    <<<"$release_record_json" >"$release_record"
  mv -- "$release_record" "$state_dir/$record_name"
  if [[ -n "$rollout" || "$environment" == production ]]; then
    result=deployed
    release_progress verified
  fi
fi
