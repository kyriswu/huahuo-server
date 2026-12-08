#!/usr/bin/env bash
set -euo pipefail
umask 077
started_at=$(date +%s)

if [[ $# -lt 1 || $# -gt 2 || ! "$1" =~ ^[a-f0-9]{40}$ || ( $# == 2 && "$2" != --rollout ) ]]; then
  printf '%s\n' 'Usage: bash verify-from-ecs.sh TEST_COMMIT_SHA [--rollout]' >&2
  exit 2
fi

sha=$1
digest=
result=passed
stage=setup
failure_report=
rollout=${2:-}
exec 3>&1
report() {
  local status=$?
  trap - EXIT
  if ((status == 0)); then
    printf '{"version":1,"sha":"%s","status":"%s","digest":"%s"}\n' "$sha" "$result" "$digest" >&3
  else
    local detail
    if [[ -n "$failure_report" ]] && detail=$(jq -ce \
        --arg sha "$sha" --arg stage "$stage" \
        '{version:1,sha:$sha,status:"failed",stage:$stage} + {check,reason,job} | with_entries(select(.value != null))' "$failure_report"); then
      printf '%s\n' "$detail" >&3
    else
      printf '{"version":1,"sha":"%s","status":"failed","stage":"%s"}\n' "$sha" "$stage" >&3
    fi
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
verify_test_tip

if [[ "$rollout" == --rollout ]]; then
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
fi

with_h5=false
if git -C "$source_dir" cat-file -e "$sha:src/entrypoints/h5.ts" 2>/dev/null; then with_h5=true; fi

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

if [[ -n "$rollout" ]]; then
  stage=baseline
  last_release=$state_dir/last-release.json
  if [[ ! -e "$last_release" ]]; then last_release=$state_dir/first-release.json; fi
  deployed_sha=$(jq -er 'select(.status=="deployed") | .sha | select(test("^[a-f0-9]{40}$"))' "$last_release")
  deployed_digest=$(jq -er '.digest | select(test("^sha256:[a-f0-9]{64}$"))' "$last_release")
  database_baseline=$(git -C "$source_dir" show "$sha:scripts/release/plan.json" | jq -er '.baseRevision')
  if [[ "$sha" != "$deployed_sha" && "$database_baseline" != "$deployed_sha" ]]; then
    printf '%s\n' 'The candidate plan must use the last successfully deployed ACK revision as its base.' >&2
    exit 1
  fi
  baseline_roles=(huahuo-worker huahuo-scheduler huahuo-api huahuo-admin)
  if git -C "$source_dir" cat-file -e "$deployed_sha:src/entrypoints/h5.ts" 2>/dev/null; then
    [[ "$with_h5" == true ]] || { printf '%s\n' 'Removing H5 requires a separate reviewed retirement.'; exit 1; }
    baseline_roles+=(huahuo-h5)
  fi
  baseline_matches() {
    kubectl --context "$context" --namespace ns-applications --request-timeout=8s \
      get deployment "${baseline_roles[@]}" -o json |
      jq -e --arg image "$repository@$deployed_digest" --argjson count "${#baseline_roles[@]}" \
        '[.items[] | .spec.template.spec.containers[0].image] | length==$count and all(.[]; .==$image)' >/dev/null
  }
  baseline_matches || { printf '%s\n' 'Reconcile the actual Deployments with the last successful ACK release first.' >&2; exit 1; }
  stage=setup
  db_target
  stage=gateway-preflight
  gateway_smoke
  h5_reserve=0
  if [[ "$with_h5" == true ]]; then h5_reserve=360; fi
  verification_args+=(--rollout-existing --rollout-deadline "$((started_at + 5100 - h5_reserve))")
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
if [[ -n "$rollout" ]]; then stage=baseline; baseline_matches; fi
if [[ "$with_h5" == true ]]; then
  stage=h5-preflight
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --env APP_ENV=test --env SERVICE_ROLE=h5 --env HOST=0.0.0.0 --env PORT=3000 \
    --env H5_PUBLIC_BASE_URL=https://h5-test.kzkeyouxiang.cn \
    "$image" node --input-type=module -e '
      import {access} from "node:fs/promises";
      import {loadH5Config} from "./dist/config/h5.js";
      const config = loadH5Config();
      if (config.publicBaseUrl !== "https://h5-test.kzkeyouxiang.cn" || config.port !== 3000) throw new Error("H5_CONFIG_INVALID");
      await access("dist/h5-ui/index.html");'
  python3 "$control_dir/release-h5.py" --context "$context" --image "$image" --check-only
fi
stage=verify
failure_report=$(mktemp "$state_dir/verify-failure.XXXXXX")
python3 "$control_dir/verify-candidate.py" "${verification_args[@]}" --image "$image" --failure-report "$failure_report"
if [[ -n "$rollout" ]]; then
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
if [[ "$with_h5" == true && ( "$bootstrap" == true || -n "$rollout" ) ]]; then
    stage=h5-rollout
    python3 "$control_dir/release-h5.py" --context "$context" --image "$image"
    stage=h5-smoke
    curl --noproxy '*' --resolve h5-test.kzkeyouxiang.cn:443:127.0.0.1 -fsS --max-time 8 \
      https://h5-test.kzkeyouxiang.cn/health/ready |
      jq -e '.success==true and .data.service=="h5" and .data.status=="ready"' >/dev/null
fi

if [[ "$bootstrap" == true || -n "$rollout" ]]; then
  stage=record
  record_name=first-release.json
  if [[ -n "$rollout" ]]; then record_name=last-release.json; fi
  release_record=$(mktemp "$state_dir/release.$sha.XXXXXX")
  printf '{"version":1,"sha":"%s","status":"deployed","digest":"%s"}\n' "$sha" "$digest" >"$release_record"
  mv -- "$release_record" "$state_dir/$record_name"
fi
