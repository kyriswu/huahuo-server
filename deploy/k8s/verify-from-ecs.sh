#!/usr/bin/env bash
set -euo pipefail
umask 077
started_at=$(date +%s)

if [[ $# -lt 1 || $# -gt 2 || ! "$1" =~ ^[a-f0-9]{40}(\.[1-9][0-9]{0,15})?$ || ( $# == 2 && "$2" != --rollout ) ]]; then
  printf '%s\n' 'Usage: bash verify-from-ecs.sh TEST_COMMIT_SHA [--rollout]' >&2
  exit 2
fi

sha=${1%%.*}
approval=
if [[ "$1" != "$sha" ]]; then
  [[ "${2:-}" == --rollout ]] || exit 2
  approval=${1#*.}
fi
digest=
result=passed
stage=setup
failure_report=
rollout=${2:-}
exec 3>&1
notify_release_result() {
  local status=$1 detail=$2 services ended elapsed outcome
  local notice_stage=$stage finished duration
  [[ "$rollout" == --rollout && -n "${log_file:-}" ]] || return 0
  if ((status == 0)); then
    [[ "$result" == deployed ]] || return 0
    outcome=success
  else
    [[ -n "${prepared_state:-}" ]] || return 0
    outcome=failure
  fi
  ended=$(date +%s) || return 1
  elapsed=$((ended - started_at))
  # Keep the best-effort send inside the existing command budget.
  (( elapsed >= 0 && elapsed <= 5088 )) || return 1
  finished=$ended
  duration=$elapsed
  if [[ "$outcome" == success && "$stage" == acceptance ]]; then
    # The owner's confirmation promotes this exact record under the release lock.
    # Report the original rollout time without counting the wait for acceptance.
    local accepted="$state_dir/last-release.json" timing
    services=$(jq -ce '.updatedRoles' "$accepted") || return 1
    timing=$(jq -er '[.rolloutFinishedAt,.rolloutSeconds]
      | select(all(.[]; type == "number")) | @tsv' "$accepted") || return 1
    read -r finished duration <<<"$timing" || return 1
    notice_stage=record
  else
    [[ -n "${prepared_state:-}" ]] || return 0
    services=$(jq -ce '.services' <<<"$prepared_state") || return 1
    case "$stage" in
      h5-rollout|h5-smoke|record) ;;
      *)
        jq -e --argjson services "$services" '
          ([.database] | inside(["started","complete","partial","not-written"])) or
          ((.deployments // "not-started") != "not-started" and any($services[]; . != "h5"))' \
          <<<"$detail" >/dev/null || return 0
        ;;
    esac
  fi
  jq -nc --arg sha "$sha" --arg attempt "${log_file##*.}" --arg status "$outcome" --arg stage "$notice_stage" \
    --argjson finished "$finished" --argjson seconds "$duration" --argjson services "$services" \
    '{sha:$sha,attempt:$attempt,status:$status,stage:$stage,finishedAt:$finished,seconds:$seconds,services:$services}' |
    timeout --kill-after=1s 9s runuser -u huahuo-notify -- /usr/bin/python3 -I \
      /etc/huahuo-auth-notify/sender.py --deployment-stdin
}

report() {
  local status=$?
  local detail=
  trap - EXIT
  if ((status == 0)); then
    if [[ -n "$failure_report" ]]; then
      detail=$(jq -ce \
        --arg sha "$sha" --arg status "$result" --arg digest "$digest" \
        '{version:1,sha:$sha,status:$status,digest:$digest} + {database,deployments,lastApplied} | with_entries(select(.value != null))' \
        "$failure_report") || detail=
    fi
    if [[ -z "$detail" ]]; then
      detail=$(printf '{"version":1,"sha":"%s","status":"%s","digest":"%s"}' "$sha" "$result" "$digest")
    fi
  else
    if [[ -n "$failure_report" ]]; then
      detail=$(jq -ce --arg sha "$sha" --arg stage "$stage" \
        '{version:1,sha:$sha,status:"failed",stage:$stage} + {check,reason,job,database,deployments,lastApplied,failedVersion} | with_entries(select(.value != null))' \
        "$failure_report") || detail=
    fi
    if [[ -z "$detail" ]]; then
      detail=$(printf '{"version":1,"sha":"%s","status":"failed","stage":"%s"}' "$sha" "$stage")
    fi
  fi
  printf '%s\n' "$detail" >&3
  if ! notify_release_result "$status" "$detail" 3>&-; then
    printf '%s\n' 'DEPLOYMENT_NOTICE_UNCONFIRMED' >&2 || true
  fi
  if [[ -n "$failure_report" ]]; then rm -f -- "$failure_report"; fi
  exit "$status"
}
trap report EXIT

state_dir=${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}
mkdir -p -- "$state_dir"
log_file=$(mktemp "$state_dir/verify.$sha.XXXXXX")
exec >>"$log_file" 2>&1

control_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source_dir=${HUAHUO_TEST_SOURCE_CHECKOUT:?Set the dedicated Server Git checkout}
repository=${HUAHUO_TEST_ACR_REPOSITORY:?Set the authorized ACR VPC repository}
context=${HUAHUO_TEST_ACK_CONTEXT:?Set the test ACK kubeconfig context}

exec 9>"$state_dir/verify.lock"
flock -n 9

bootstrap=${HUAHUO_TEST_ACK_BOOTSTRAP_EMPTY_DB:-false}
verification_args=(--context "$context")
db_target() {
  verification_args+=(--expected-db-host "${HUAHUO_TEST_ACK_EXPECTED_DB_HOST:?Set the designated test database host}"
    --expected-db-port "${HUAHUO_TEST_ACK_EXPECTED_DB_PORT:-5432}"
    --expected-database "${HUAHUO_TEST_ACK_EXPECTED_DATABASE:?Set the designated test database name}")
}
case "$bootstrap" in
  false) ;;
  true)
    if [[ -n "$rollout" || -e "$state_dir/first-release.json" ]]; then
      printf '%s\n' 'The first ACK release is already recorded.'
      exit 1
    fi
    verification_args+=(--bootstrap-empty-db)
    db_target
    ;;
  *) printf '%s\n' 'The ACK bootstrap setting must be true or false.'; exit 1 ;;
esac

# The fixed caller has already verified a successful push CI for this test SHA.
# Recheck the tip on the build host and use only the committed Git archive.
verify_test_tip() {
  git -C "$source_dir" fetch --quiet --no-tags origin refs/heads/test
  if [[ "$(git -C "$source_dir" rev-parse --verify FETCH_HEAD)" != "$sha" ]]; then
    printf '%s\n' 'The requested candidate is no longer the test tip.'
    exit 1
  fi
}
stage=source
pending="$state_dir/maintenance-pending.json"
acceptance_source=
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
  if [[ "$run_title" != "Test ACK maintenance $sha" ]]; then
    stage=acceptance
    prefix="Test ACK acceptance $sha "
    [[ "$run_title" == "$prefix"* ]] || exit 1
    acceptance_source=${run_title#"$prefix"}
    [[ "$acceptance_source" =~ ^[1-9][0-9]{0,15}$ && "$acceptance_source" != "$approval" ]] || exit 1
    # Only a previously verified maintenance run can leave this draft. Its
    # terminal Actions status may reflect lost polling after the host completed.
    [[ -f "$pending" && ! -L "$pending" && -O "$pending" ]] || exit 1
    digest=$(jq -er --arg sha "$sha" --arg run "$acceptance_source" '
      select(.version==1 and .status=="deployed" and .sha==$sha and .maintenanceRun==$run)
      | .digest | select(test("^sha256:[a-f0-9]{64}$"))' "$pending")
  fi
fi
if [[ -z "$acceptance_source" ]]; then
  verify_test_tip
fi
if [[ -n "$approval" && -z "$acceptance_source" ]]; then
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
export KUBECONFIG="$credentials_dir/test-kubeconfig"
if ! credential_result=$(bash "$control_dir/refresh-test-credentials.sh" cn-beijing \
    c9a2fc630daa742ee85b5d0e2e7bbbaac "$KUBECONFIG" "$context" 2>&1); then
  reason=CREDENTIAL_REFRESH_FAILED
  if [[ "$credential_result" =~ ^TEST_ACK_CREDENTIAL_[A-Z_]+$ ]]; then reason=${credential_result#TEST_ACK_}; fi
  failure_report=$(mktemp "$state_dir/credential-failure.XXXXXX")
  jq -n --arg reason "$reason" '{reason:$reason}' >"$failure_report"
  exit 1
fi
[[ "$credential_result" == TEST_ACK_CREDENTIAL_REFRESHED ]]
stage=source

if [[ "$rollout" == --rollout && -z "$acceptance_source" ]]; then
  scope=$(python3 -I "$control_dir/test-release-scope.py" "$source_dir" "$sha")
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
    server) ;;
    *) printf '%s\n' 'Mixed voiceprint and Server changes require a reviewed Server plan.'; exit 1 ;;
  esac
  if [[ -e "$pending" || -L "$pending" ]]; then
    stage=acceptance
    printf '%s\n' 'A maintenance release is awaiting manual acceptance.' >&2
    exit 1
  fi
fi

gateway_host=test-api.hzkeyouxiang.cn
gateway=https://$gateway_host
gateway_smoke() {
  local path response status
  for path in live ready; do
    curl --silent --show-error --fail --max-time 5 --noproxy '*' \
      --resolve "$gateway_host:443:127.0.0.1" "$gateway/health/$path" |
      jq -e --arg status "$path" '.success==true and .data.service=="api-server" and .data.status==$status' >/dev/null
  done
  response=$(mktemp "$state_dir/anonymous.XXXXXX")
  status=$(curl --silent --show-error --max-time 5 --noproxy '*' \
    --resolve "$gateway_host:443:127.0.0.1" -o "$response" -w '%{http_code}' "$gateway/api/v1/me/status") || status=000
  if [[ "$status" != 401 ]] || ! jq -e '.success==false and .error.code=="UNAUTHORIZED"' "$response" >/dev/null; then
    rm -f -- "$response"
    printf '%s\n' 'The test gateway did not reject an anonymous request as expected.' >&2
    return 1
  fi
  rm -f -- "$response"
}

deployment_matches() {
  local expected_digests="$1"
  local deployment_names=()
  read -r -a deployment_names <<<"$(jq -r 'keys | map("huahuo-" + .) | join(" ")' <<<"$expected_digests")"
  kubectl --context "$context" --namespace ns-applications --request-timeout=8s \
    get deployment "${deployment_names[@]}" -o json |
    python3 -I "$control_dir/release-state.py" matches --digests "$expected_digests" --repository "$repository"
}

if [[ -n "$acceptance_source" ]]; then
  stage=acceptance
  deployment_matches "$(jq -ec '.roleDigests' "$pending")"
  gateway_smoke
  mv -- "$pending" "$state_dir/last-release.json"
  result=deployed
  exit 0
fi

with_h5=false
if git -C "$source_dir" cat-file -e "$sha:src/entrypoints/h5.ts" 2>/dev/null; then with_h5=true; fi
update_h5=$with_h5
prepared_state=

if [[ -n "$rollout" ]]; then
  stage=baseline
  last_release=$state_dir/last-release.json
  if [[ ! -e "$last_release" ]]; then last_release=$state_dir/first-release.json; fi
  deployed_sha=$(jq -er 'select(.status=="deployed") | .sha | select(test("^[a-f0-9]{40}$"))' "$last_release")
  had_h5=false
  if git -C "$source_dir" cat-file -e "$deployed_sha:src/entrypoints/h5.ts" 2>/dev/null; then had_h5=true; fi
  selection_args=()
  if [[ -n "$approval" ]]; then selection_args+=(--maintenance); fi
  prepared_state=$(git -C "$source_dir" show "$sha:scripts/release/plan.json" |
    python3 -I "$control_dir/release-state.py" prepare --state "$last_release" --sha "$sha" \
      --has-h5 "$with_h5" --had-h5 "$had_h5" "${selection_args[@]}")
  baseline_digests=$(jq -c '.roleDigests' <<<"$prepared_state")
  read -r -a selected_services <<<"$(jq -r '.services | join(" ")' <<<"$prepared_state")"
  update_h5=$(jq -r '.services | index("h5") != null' <<<"$prepared_state")
  deployment_matches "$baseline_digests" || { printf '%s\n' 'Reconcile the actual Deployments with the last successful ACK release first.' >&2; exit 1; }
  stage=setup
  db_target
  stage=gateway-preflight
  gateway_smoke
  h5_reserve=0
  if [[ "$update_h5" == true ]]; then h5_reserve=360; fi
  verification_args+=(--rollout-existing --rollout-deadline "$((started_at + 5100 - h5_reserve))" \
    --services "${selected_services[@]}")
  automatic_migrations=$(jq -c '.automaticMigrations' <<<"$prepared_state")
  if [[ "$automatic_migrations" != '[]' ]]; then
    verification_args+=(--automatic-migrations "$automatic_migrations")
  fi
  if [[ -n "$approval" ]]; then
    verification_args+=(--membership-maintenance --rollout-timeout 300)
  fi
fi

cd -- "$source_dir"
stage=build
image=$(bash "$control_dir/build-and-push.sh" "$sha" "$repository" "${HUAHUO_TEST_BUILD_PLATFORM:-}")
digest=${image##*@}
if [[ "$image" != "$repository@$digest" || ! "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  printf '%s\n' 'Build did not return an immutable digest for the configured repository.'
  exit 1
fi
printf 'Candidate %s -> %s\n' "$sha" "$digest"
if [[ "$bootstrap" == true || -n "$rollout" ]]; then
  stage=source
  verify_test_tip
fi
if [[ -n "$rollout" ]]; then stage=baseline; deployment_matches "$baseline_digests"; fi
if [[ "$update_h5" == true ]]; then
  stage=h5-preflight
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --env APP_ENV=test --env SERVICE_ROLE=h5 --env HOST=0.0.0.0 --env PORT=3000 \
    --env H5_PUBLIC_BASE_URL=https://h5-test.hzkeyouxiang.cn \
    "$image" node --input-type=module -e '
      import {access} from "node:fs/promises";
      import {loadH5Config} from "./dist/config/h5.js";
      const config = loadH5Config();
      if (config.publicBaseUrl !== "https://h5-test.hzkeyouxiang.cn" || config.port !== 3000) throw new Error("H5_CONFIG_INVALID");
      await access("dist/h5-ui/index.html");'
  python3 "$control_dir/release-h5.py" --context "$context" --image "$image" --check-only
fi
stage=verify
failure_report=$(mktemp "$state_dir/verify-failure.XXXXXX")
python3 "$control_dir/verify-candidate.py" "${verification_args[@]}" --image "$image" --failure-report "$failure_report"
if [[ -n "$rollout" && -z "$approval" ]]; then
  stage=gateway-smoke
  gateway_smoke
  if [[ -n "${HUAHUO_TEST_ACK_SMOKE_ENV:-}" ]]; then
    docker run --rm --network host --add-host "$gateway_host:127.0.0.1" \
      --env-file "$HUAHUO_TEST_ACK_SMOKE_ENV" --env "SMOKE_BASE_URL=$gateway" \
      --mount "type=bind,src=$control_dir/../../scripts/release/smoke.mjs,dst=/tmp/release-smoke.mjs,readonly" \
      "$image" node /tmp/release-smoke.mjs
  fi
  result=deployed
fi
if [[ "$update_h5" == true && ( "$bootstrap" == true || -n "$rollout" ) ]]; then
    stage=h5-rollout
    python3 "$control_dir/release-h5.py" --context "$context" --image "$image"
fi
if [[ "$with_h5" == true && ( "$bootstrap" == true || -n "$rollout" ) ]]; then
    stage=h5-smoke
    curl --noproxy '*' --resolve h5-test.hzkeyouxiang.cn:443:127.0.0.1 -fsS --max-time 8 \
      https://h5-test.hzkeyouxiang.cn/health/ready |
      jq -e '.success==true and .data.service=="h5" and .data.status=="ready"' >/dev/null
fi

if [[ "$bootstrap" == true || -n "$rollout" ]]; then
  stage=record
  record_name=first-release.json
  if [[ -n "$rollout" ]]; then record_name=last-release.json; fi
  release_record=$(mktemp "$state_dir/release.$sha.XXXXXX")
  if [[ -n "$rollout" ]]; then
    python3 -I "$control_dir/release-state.py" record --sha "$sha" --digest "$digest" \
      <<<"$prepared_state" |
      jq --arg run "$approval" --argjson started "$started_at" '
        if $run=="" then .
        else (now | floor) as $end |
          . + {maintenanceRun:$run,rolloutFinishedAt:$end,rolloutSeconds:($end - $started)}
        end' >"$release_record"
  else
    python3 -I "$control_dir/release-state.py" initial --sha "$sha" --digest "$digest" \
      --has-h5 "$with_h5" >"$release_record"
  fi
  deployment_matches "$(jq -c '.roleDigests' "$release_record")"
  if [[ -n "$approval" ]]; then
    # Keep the proposed success record private until the owner confirms it.
    mv -- "$release_record" "$pending"
    result=awaiting-acceptance
  else
    mv -- "$release_record" "$state_dir/$record_name"
  fi
fi
