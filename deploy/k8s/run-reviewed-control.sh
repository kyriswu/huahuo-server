#!/usr/bin/env bash
set -euo pipefail
umask 077

request=${1:-}
[[ $# == 2 && $2 == --rollout && $request =~ ^([0-9a-f]{40})\.([1-9][0-9]{0,15})$ ]] || exit 2
sha=${BASH_REMATCH[1]}
run=${BASH_REMATCH[2]}
source_dir=${HUAHUO_TEST_SOURCE_CHECKOUT:?}
state_dir=${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}
mkdir -p -- "$state_dir"
scratch=$(mktemp -d "$state_dir/control.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
failed_source() {
  printf '{"version":1,"sha":"%s","status":"failed","stage":"source"}\n' "$sha"
  exit 1
}
api=https://api.github.com/repos/kyriswu/huahuo-server/actions/runs
github() { curl --noproxy '*' -fsS --max-time 12 --max-filesize 2000000 "$1"; }
metadata=$(github "$api/$run" | jq -ce --arg run "$run" '
  select((.id|tostring)==$run and .status=="in_progress" and .head_branch=="main"
    and (.event=="workflow_run" or .event=="workflow_dispatch") and .workflow_id==419017189
    and .path==".github/workflows/test-server-release.yml" and .repository.id==1415659399 and .head_repository.id==1415659399
    and (.head_sha|test("^[a-f0-9]{40}$")) and (.run_attempt|type=="number" and floor==. and .>=1 and .<=999999))') || failed_source
control=$(jq -r '.head_sha' <<<"$metadata")
attempt=$(jq -r '.run_attempt' <<<"$metadata")
active_job() {
  github "$api/$run/attempts/$attempt/jobs?per_page=50" | jq -er --arg sha "$sha" --arg control "$control" \
  --argjson run "$run" --argjson attempt "$attempt" '
    select(.total_count==(.jobs|length)) | [.jobs[] | select(.run_id==$run and .run_attempt==$attempt and .head_sha==$control
      and .status=="in_progress" and (.name=="部署到测试 K8S 集群" or .name=="维护并部署到测试 K8S 集群")) | .steps | select(
        any(.[]; .name==("发布候选 · "+$sha) and .conclusion=="success") and
        any(.[]; .name=="核对待发布的测试提交" and .conclusion=="success") and
        any(.[]; .name=="执行部署并核对测试 K8S 集群回执" and .status=="in_progress"))]
    | select(length==1) | [.[0][] | select(.conclusion=="success") | .name | select(.=="发布服务 · server" or .=="发布服务 · voiceprint")]
    | select(length==1) | .[0]'
}
# The jobs API may briefly lag the runner that just sent this command.
lane_step=$(active_job) || { sleep 1; lane_step=$(active_job); } || { sleep 2; lane_step=$(active_job); } || failed_source
[[ $(git -C "$source_dir" ls-remote --exit-code origin refs/heads/main | cut -f1) == "$control" ]] || failed_source
git -C "$source_dir" fetch --quiet --no-tags --no-write-fetch-head origin "$control" || failed_source
git -C "$source_dir" archive "$control" -- deploy/k8s | tar -x -C "$scratch" || failed_source

argument=$sha
title=$(jq -r '.display_title' <<<"$metadata")
event=$(jq -r '.event' <<<"$metadata")
if [[ "$event" == workflow_dispatch && "$title" == "Test ACK maintenance $sha" ]]; then
  # The pinned entry independently verifies the maintenance actor, attempt and window.
  argument=$request
elif [[ "$event" == workflow_run ]]; then
  [[ "$title" =~ ^测试环境更新\ ·\ $sha\ ·\ CI\ [1-9][0-9]*$ ]] || failed_source
else
  [[ "$title" == '测试环境更新 · 手动恢复 · CI manual' ]] || failed_source
fi
export HUAHUO_TEST_CONTROL_RUN="$run" HUAHUO_TEST_CONTROL_SHA="$control" HUAHUO_TEST_CONTROL_LANE="${lane_step##* }"
status=0
bash "$scratch/deploy/k8s/verify-from-ecs.sh" "$argument" --rollout >"$scratch/receipt" || status=$?
jq -cse --arg sha "$sha" --arg control "$control" --arg run "$run" '
  select(length==1) | .[0] | select(type=="object" and .sha==$sha)
  | . + {controlSha:$control,runId:$run}' "$scratch/receipt" || failed_source
exit "$status"
