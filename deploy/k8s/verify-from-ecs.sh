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
scope=server
failure_report=
rollout=${2:-}
exec 3>&1
report() {
  local status=$?
  trap - EXIT
  if ((status == 0)); then
    release_receipt "$result" >&3
  elif [[ "$scope" == audio-extractor ]]; then
    local audio_stage=preflight digest_value=null
    case "$stage" in
      build) audio_stage=build ;;
      verify|record) audio_stage=rollout ;;
    esac
    if [[ -s "$failure_report" ]]; then
      local verified_stage
      if verified_stage=$(jq -er '.stage | select(.=="preflight" or .=="authorization" or .=="rollout")' "$failure_report"); then
        audio_stage=$verified_stage
      fi
    fi
    if [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then printf -v digest_value '"%s"' "$digest"; fi
    printf '{"version":1,"sha":"%s","status":"failed","lane":"audio-extractor","stage":"%s","digest":%s}\n' \
      "$sha" "$audio_stage" "$digest_value" >&3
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
release_receipt() {
  if [[ "$scope" == audio-extractor ]]; then
    printf '{"version":1,"sha":"%s","status":"%s","lane":"audio-extractor","digest":"%s"}\n' "$sha" "$1" "$digest"
  else
    printf '{"version":1,"sha":"%s","status":"%s","digest":"%s"}\n' "$sha" "$1" "$digest"
  fi
}
trap report EXIT

state_dir=${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}
record_dir=$state_dir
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
build_args=("$sha" "$repository" "${HUAHUO_TEST_BUILD_PLATFORM:-}")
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
    voiceprint|audio-extractor)
      curl --noproxy '*' -fsS --max-time 12 \
        "https://api.github.com/repos/kyriswu/huahuo-server/actions/runs?branch=test&event=push&head_sha=$sha&per_page=100" |
        jq -e --arg sha "$sha" --arg workflow ".github/workflows/$scope-ci.yml" '
          (.total_count == (.workflow_runs | length)) and
          (.workflow_runs | map(select(.path==$workflow and .head_sha==$sha and .id>0 and
            .head_branch=="test" and .event=="push" and .head_repository.full_name=="kyriswu/huahuo-server"))
           | max_by(.id) | .status=="completed" and .conclusion=="success")' >/dev/null
      ;;
    server) ;;
    mixed-audio-extractor) printf '%s\n' 'Audio Extractor changes must have a standalone test PR.'; exit 1 ;;
    *) printf '%s\n' 'Mixed voiceprint and Server changes require a reviewed Server plan.'; exit 1 ;;
  esac
  if [[ "$scope" == voiceprint ]]; then
    exec bash "$control_dir/voiceprint/release-from-node01.sh" "$sha" >&3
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

if [[ "$scope" == audio-extractor ]]; then
  stage=preflight
  case "$(git -C "$source_dir" remote get-url origin)" in
    https://github.com/kyriswu/huahuo-server|https://github.com/kyriswu/huahuo-server.git|git@github.com:kyriswu/huahuo-server.git|ssh://git@github.com/kyriswu/huahuo-server.git) ;;
    *) printf '%s\n' 'Unexpected Audio Extractor source repository.'; exit 1 ;;
  esac
  [[ "${HUAHUO_TEST_BUILD_PLATFORM:-}" == linux/arm64 ]] || {
    printf '%s\n' 'The test Audio Extractor requires the configured linux/arm64 build platform.'; exit 1;
  }
  record_dir="$state_dir/audio-extractor"
  mkdir -p -- "$record_dir"
  failure_report=$(mktemp "$record_dir/verify-failure.XXXXXX")
  verification_args+=(--workload audio-extractor)
  python3 "$control_dir/verify-candidate.py" "${verification_args[@]}" --preflight-only --failure-report "$failure_report"
  verification_args+=(--rollout-existing --rollout-deadline "$((started_at + 5100))"
    --source-checkout "$source_dir" --expected-test-sha "$sha")
  build_args+=(audio-extractor)
elif [[ -n "$rollout" ]]; then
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
  baseline_matches() {
    kubectl --context "$context" --namespace ns-applications --request-timeout=8s \
      get deployment huahuo-worker huahuo-scheduler huahuo-api huahuo-admin -o json |
      jq -e --arg image "$repository@$deployed_digest" \
        '[.items[] | .spec.template.spec.containers[0].image] | length==4 and all(.[]; .==$image)' >/dev/null
  }
  baseline_matches || { printf '%s\n' 'Reconcile the actual Deployments with the last successful ACK release first.' >&2; exit 1; }
  stage=setup
  db_target
  stage=gateway-preflight
  gateway_smoke
  verification_args+=(--rollout-existing --rollout-deadline "$((started_at + 5100))")
fi

cd -- "$source_dir"
stage=build
image=$(bash "$control_dir/build-and-push.sh" "${build_args[@]}")
candidate_digest=${image##*@}
if [[ "$image" != "$repository@$candidate_digest" || ! "$candidate_digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  printf '%s\n' 'Build did not return an immutable digest for the configured repository.'
  exit 1
fi
digest=$candidate_digest
printf 'Candidate %s -> %s\n' "$sha" "$digest"
if [[ "$bootstrap" == true || -n "$rollout" ]]; then
  stage=source
  verify_test_tip
fi
if [[ -n "$rollout" && "$scope" == server ]]; then stage=baseline; baseline_matches; fi
stage=verify
if [[ -z "$failure_report" ]]; then failure_report=$(mktemp "$record_dir/verify-failure.XXXXXX"); fi
python3 "$control_dir/verify-candidate.py" "${verification_args[@]}" --image "$image" --failure-report "$failure_report"
if [[ -n "$rollout" && "$scope" == server ]]; then
  stage=gateway-smoke
  gateway_smoke
  if [[ -n "${HUAHUO_TEST_ACK_SMOKE_ENV:-}" ]]; then
    docker run --rm --network host --add-host "$gateway_host:127.0.0.1" \
      --env-file "$HUAHUO_TEST_ACK_SMOKE_ENV" --env "SMOKE_BASE_URL=$gateway" \
      --mount "type=bind,src=$control_dir/../../scripts/release/smoke.mjs,dst=/tmp/release-smoke.mjs,readonly" \
      "$image" node /tmp/release-smoke.mjs
  fi
fi
if [[ "$bootstrap" == true || -n "$rollout" ]]; then
  stage=record
  record_name=first-release.json
  if [[ -n "$rollout" ]]; then
    record_name=last-release.json
    result=deployed
  fi
  release_record=$(mktemp "$record_dir/release.$sha.XXXXXX")
  release_receipt deployed >"$release_record"
  mv -- "$release_record" "$record_dir/$record_name"
fi
