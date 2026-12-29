#!/usr/bin/env bash
set -euo pipefail
umask 077

# Installed as the fixed production Cloud Assistant entry. The sole input is SHA.run.
[[ $# == 1 && $1 =~ ^([0-9a-f]{40})\.([1-9][0-9]{0,15})$ ]] || exit 2
sha=${BASH_REMATCH[1]}
run=${BASH_REMATCH[2]}
repo=/opt/huahuo-server
state=/var/lib/huahuo-production-ack
api=https://api.github.com/repos/kyriswu/huahuo-server
github() { curl --disable --noproxy '*' --proto '=https' -fsS --max-time 12 --max-filesize 2000000 "$api/$1"; }
fail() {
  printf '{"version":1,"sha":"%s","status":"failed","stage":"source"}\n' "$sha"
  exit 1
}
github "actions/runs/$run" | jq -e --arg run "$run" --arg sha "$sha" '
  (.id|tostring)==$run and .status=="in_progress" and .head_branch=="main" and .head_sha==$sha
  and .event=="workflow_run" and .workflow_id==419300434 and .run_attempt==1
  and .path==".github/workflows/main-release-readiness.yml"
  and .repository.id==1415659399 and .head_repository.id==1415659399' >/dev/null || fail
active_job() {
  github "actions/runs/$run/attempts/1/jobs?per_page=50" | jq -e --arg sha "$sha" --argjson run "$run" '
    .total_count==(.jobs|length) and
    ([.jobs[] | select(.run_id==$run and .run_attempt==1 and .head_sha==$sha and .status=="in_progress"
      and .name=="部署到正式 K8S 集群") | .steps | select(
      any(.[]; .name=="核对正式环境身份和主线提交" and .conclusion=="success") and
      any(.[]; .name=="执行部署并核对正式 K8S 集群回执" and .status=="in_progress"))] | length)==1' >/dev/null
}
active_job || { sleep 2; active_job; } || fail
# A previously verified checkout can be used even when Git's HTTPS transport is unavailable.
github git/ref/heads/main | jq -e --arg sha "$sha" '
  .ref=="refs/heads/main" and .object.type=="commit" and .object.sha==$sha' >/dev/null || fail
tree=$(github "git/commits/$sha" | jq -er --arg sha "$sha" '
  select(.sha==$sha) | .tree.sha | select(test("^[a-f0-9]{40}$"))') || fail
if ! git -C "$repo" cat-file -e "$sha^{commit}" 2>/dev/null; then
  timeout 90s git -C "$repo" fetch --quiet --no-tags --no-write-fetch-head origin "$sha" || fail
fi
[[ $(git -C "$repo" rev-parse --verify "$sha^{tree}") == "$tree" ]] || fail

[[ -d "$state" && ! -L "$state" && -O "$state" ]] || fail
scratch=$(mktemp -d "$state/control.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
git -C "$repo" archive "$sha" -- deploy/k8s scripts/release/smoke.mjs | tar -x -C "$scratch" || fail
export HUAHUO_RELEASE_ENVIRONMENT=production HUAHUO_PRODUCTION_CONTROL_SHA="$sha" HUAHUO_PRODUCTION_CONTROL_RUN="$run"
args=("$sha")
if [[ -f "$state/first-release.json" || -f "$state/last-release.json" ]]; then
  args+=(--rollout)
else
  [[ "${HUAHUO_PRODUCTION_BOOTSTRAP_SHA:-}" == "$sha" ]] || fail
fi
status=0
bash "$scratch/deploy/k8s/verify-from-ecs.sh" "${args[@]}" >"$scratch/receipt" || status=$?
jq -cse --arg sha "$sha" --arg run "$run" '
  select(length==1) | .[0] | select(type=="object" and .sha==$sha)
  | . + {controlSha:$sha,runId:$run}' "$scratch/receipt" || fail
exit "$status"
