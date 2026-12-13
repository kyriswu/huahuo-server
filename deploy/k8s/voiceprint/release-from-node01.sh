#!/usr/bin/env bash
# Invoked from the protected main control archive on the test Node01.
set -euo pipefail
umask 077

fail() { printf 'voiceprint: %s\n' "$*" >&2; exit 1; }
[[ $# == 1 && "$1" =~ ^[a-f0-9]{40}$ ]] || fail 'expected one full lowercase Git SHA'
sha=$1
exec 3>&1
stage=preflight
confirmed_digest=null
scratch=
log_path=
previous_field=
reason=
progress_pid=
finish() {
  local rc=$? receipt
  trap - EXIT
  set +e
  if [[ -n "$progress_pid" ]]; then finish_release_progress "$rc"; fi
  if ((rc != 0)); then
    local reason_field=
    if [[ $stage == build && -n $log_path ]]; then
      if [[ -z $reason ]]; then
        reason=$(python3 -I "$control_dir/classify-build.py" current "$state_dir" "$sha" "${log_path##*/}") || reason=other
      fi
      case "$reason" in apt|pip|python-base|model|acr-push|digest|other) ;; *) reason=other ;; esac
      printf -v reason_field ',"reason":"%s"' "$reason"
    fi
    printf -v receipt '{"version":1,"sha":"%s","status":"failed","stage":"%s","digest":%s%s%s}' "$sha" "$stage" "$confirmed_digest" "$reason_field" "$previous_field"
    printf '%s\n' "$receipt" >&3
    [[ -z "$log_path" ]] || printf '%s\n' "$receipt" >>"$log_path"
  fi
  [[ -z "$scratch" ]] || rm -rf -- "$scratch"
  exit "$rc"
}
trap finish EXIT
namespace=ns-applications
name=huahuo-voiceprint
pool_key=alibabacloud.com/nodepool-id
source_dir=${HUAHUO_TEST_SOURCE_CHECKOUT:?Set the dedicated Server Git checkout}
context=${HUAHUO_TEST_ACK_CONTEXT:?Set the verified test context}
repository=${HUAHUO_TEST_ACR_REPOSITORY:?Set the existing Server ACR repository}
control_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$control_dir/../release-progress.sh"
state_dir=${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}/voiceprint
manifest=$control_dir/k8s.yaml
[[ -f "$manifest" ]] || fail 'protected control archive is missing k8s.yaml'
[[ "$repository" =~ ^huahuoai-docker-hub-registry-vpc\.cn-beijing\.cr\.aliyuncs\.com/[a-z0-9._-]+/[a-z0-9._-]+$ ]] || fail 'expected the Beijing ACR VPC repository'

mkdir -p -- "$state_dir"
# FD 9 holds the shared Server release lock across the exec from verify-from-ecs.sh.
exec 8>"$state_dir/deploy.lock"
flock -w 60 8 || fail 'another voiceprint deployment is running'
remember_previous_build() {
  local previous_sha=$1 previous_reason
  [[ "$previous_sha" =~ ^[a-f0-9]{40}$ ]] || return 0
  previous_reason=$(python3 -I "$control_dir/classify-build.py" previous "$state_dir" "$previous_sha") || return 0
  case "$previous_reason" in
    apt|pip|python-base|model|acr-push|digest|other)
      printf -v previous_field ',"previousBuildSha":"%s","previousBuildReason":"%s"' "$previous_sha" "$previous_reason" ;;
  esac
}
remember_previous_build "$sha"
scratch=$(mktemp -d "$state_dir/run.XXXXXX")
log_path=$(mktemp "$state_dir/verify.$sha.XXXXXX")
exec >"$log_path" 2>&1
start_release_progress "$state_dir" "$control_dir/.." "$sha"
release_progress services voiceprint

k() { kubectl --context="$context" --namespace="$namespace" "$@"; }
git_source() { git -C "$source_dir" "$@"; }
case "$(git_source remote get-url origin)" in
  https://github.com/kyriswu/huahuo-server|https://github.com/kyriswu/huahuo-server.git|git@github.com:kyriswu/huahuo-server.git|ssh://git@github.com/kyriswu/huahuo-server.git) ;;
  *) fail 'unexpected source repository';;
esac
# The outer Node01 runner already verified the successful exact-SHA test push CI.
verify_tip() {
  [[ "$(git_source ls-remote --exit-code origin refs/heads/test)" == "$sha"$'\t'refs/heads/test ]] || fail 'test branch tip changed'
}
verify_tip
git_source fetch --quiet --no-tags --no-write-fetch-head origin '+refs/heads/test:refs/voiceprint-release/test'
[[ "$(git_source rev-parse --verify refs/voiceprint-release/test)" == "$sha" ]] || fail 'source tip changed while fetching'
if [[ -z "$previous_field" ]] && [[ "$(python3 -I "$control_dir/../test-release-scope.py" "$source_dir" "$sha")" == voiceprint ]]; then
  # Look back exactly one first parent when fixing an independent voiceprint merge.
  if parent_sha=$(git_source rev-parse --verify "${sha}^1"); then remember_previous_build "$parent_sha"; fi
fi

need_access() {
  if ! k auth can-i "$1" "$2" --quiet; then
    stage=authorization
    printf 'voiceprint preflight: missing %s %s on test ACK; see bootstrap prerequisites.\n' "$1" "$2" >&2
    return 1
  fi
}
platform=${HUAHUO_TEST_BUILD_PLATFORM:?Expected a platform from the fixed Node01 runner}
[[ "$platform" =~ ^linux/(arm64|amd64)$ ]] || fail 'unsupported host-configured build platform'
build_arch=${platform#linux/}
for role in api worker; do
  need_access get "deployment.apps/huahuo-$role"
  k get deployment "huahuo-$role" -o json | jq -e --arg role "$role" --arg prefix "$repository@sha256:" --arg arch "$build_arch" '
    .status.availableReplicas>0 and (.spec.template.spec.nodeSelector["kubernetes.io/arch"] // $arch)==$arch and [.spec.template.spec.containers[] | select(.name==$role) | .image | startswith($prefix)] == [true]' >/dev/null
done
stage=build
release_progress building
tag=$repository:voiceprint-$sha
digest_path=$state_dir/$sha-$build_arch.digest
if [[ -s "$digest_path" ]]; then
  reason=digest
  read -r digest <"$digest_path"
else
  build_args=(--progress=plain)
  # Only use the reviewed Beijing sources on revisions that declare this contract.
  if git_source show "${sha}:services/voiceprint/Dockerfile" | grep -Fx 'ARG VOICEPRINT_BUILD_SOURCE=official' >/dev/null; then
    build_args+=(--build-arg VOICEPRINT_BUILD_SOURCE=beijing)
  fi
  git_source archive --format=tar "${sha}:services/voiceprint" |
    docker buildx build --platform "$platform" --label "org.opencontainers.image.revision=$sha" \
      "${build_args[@]}" --tag "$tag" --push --metadata-file "$scratch/build.json" -
  reason=digest
  digest=$(jq -er '."containerimage.digest" | strings | select(test("^sha256:[0-9a-f]{64}$"))' "$scratch/build.json")
  printf '%s\n' "$digest" >"$scratch/digest"
  mv -- "$scratch/digest" "$digest_path"
fi
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'invalid build digest'
docker buildx imagetools inspect "$tag" >"$scratch/inspect"
remote_digest=$(awk '/^Digest:/ && !seen {print $2; seen=1}' "$scratch/inspect")
[[ "$remote_digest" == "$digest" ]] || fail 'tag and recorded digest disagree'
printf -v confirmed_digest '"%s"' "$digest"
image=$repository@$digest
printf 'Verified immutable voiceprint image %s\n' "$image"
stage=preflight
verify_tip
stage=authorization
for resource in "deployment.apps/$name" "service/$name" "networkpolicy.networking.k8s.io/$name"; do
  need_access get "$resource"; need_access patch "$resource"
  if ! k get "$resource" -o name >/dev/null; then
    printf 'voiceprint preflight: missing bootstrap object %s.\n' "$resource" >&2
    exit 1
  fi
done
need_access get "horizontalpodautoscaler.autoscaling/$name"
k get horizontalpodautoscaler "$name" -o json | jq -er --arg target "$name" '
  .spec | select(.scaleTargetRef.apiVersion=="apps/v1" and .scaleTargetRef.kind=="Deployment"
    and .scaleTargetRef.name==$target and .minReplicas>=1 and .maxReplicas>=.minReplicas)
  | [.minReplicas,.maxReplicas] | @tsv' >"$scratch/replica-range" ||
  fail 'the reviewed voiceprint HPA must be bootstrapped before rollout'
IFS=$'\t' read -r min_replicas max_replicas <"$scratch/replica-range"
[[ "$min_replicas" =~ ^[1-9][0-9]*$ && "$max_replicas" =~ ^[1-9][0-9]*$ ]] || fail 'invalid HPA replica range'
stage=preflight
# Bootstrap verified this pool against actual ready API/Worker nodes, the
# permanent-pool inventory and the on-demand taint. Daily releases preserve it.
k get deployment "$name" -o json | jq -er --arg key "$pool_key" '
  .spec.template.spec.nodeSelector | [.[$key],.["kubernetes.io/arch"]]
  | select(all(.[]; type=="string" and length>0)) | @tsv' >"$scratch/target"
IFS=$'\t' read -r pool arch <"$scratch/target"
[[ "$pool" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$ && "$arch" == "$build_arch" ]] ||
  fail 'the preconfigured permanent pool selector does not match the verified platform'

stage=rollout
release_progress changing voiceprint
rollout_started_at=$(date +%s)

# Render only the protected main control template. Apply ingress restrictions before the workload.
python3 "$control_dir/render.py" "$manifest" "$scratch" "$image" "$pool" "$arch"
k get deployment "$name" -o json >"$scratch/live-deployment.json"
# Remove only the old client-side apply ownership of replicas. Otherwise the
# first apply with no replicas in the manifest can reset the HPA's live scale.
jq -c '
  (.metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"] // "{}") | fromjson
  | select(.spec.replicas != null) | del(.spec.replicas)
' "$scratch/live-deployment.json" >"$scratch/last-applied.json"
if [[ -s "$scratch/last-applied.json" ]]; then
  k apply set-last-applied -f "$scratch/last-applied.json" -o name
fi
for kind in NetworkPolicy Service Deployment; do
  k apply --dry-run=server -f "$scratch/$kind.yaml" -o name
done
for kind in NetworkPolicy Service Deployment; do k apply -f "$scratch/$kind.yaml" -o name; done
# The one-time bootstrap creates a dormant Deployment. Activate it only
# after the verified image is installed; regular releases never set scale.
if jq -e '.spec.replicas == 0' "$scratch/live-deployment.json" >/dev/null; then
  k patch deployment "$name" --type=merge --patch "{\"spec\":{\"replicas\":$min_replicas}}" -o name
fi
# Watch is not needed. Poll this named Deployment until its new ReplicaSet is
# fully available; its startup probe performs /readyz and anonymous 401 checks.
for ((attempt=0; attempt<144; attempt++)); do
  if k get deployment "$name" -o json | jq -e --arg image "$image" --arg pool "$pool" --arg key "$pool_key" --arg arch "$arch" --argjson min "$min_replicas" --argjson max "$max_replicas" '
    (.spec.replicas) as $desired
    | .status.observedGeneration==.metadata.generation and $desired>=$min and $desired<=$max
    and .status.replicas==$desired and .status.availableReplicas==$desired
    and .status.readyReplicas==$desired and .status.updatedReplicas==$desired
    and .spec.template.spec.nodeSelector[$key]==$pool and .spec.template.spec.nodeSelector["kubernetes.io/arch"]==$arch
    and [.spec.template.spec.containers[] | select(.name=="voiceprint" and .image==$image)
      | .startupProbe.exec.command | last | (contains("/v1/embeddings") and contains("401"))]==[true]' >/dev/null; then
    break
  fi
  sleep 5
done
((attempt < 144)) || fail 'rollout or startup authentication probe failed to become ready'
rollout_finished_at=$(date +%s)
release_progress checked voiceprint
release_progress verified
deployment_field=
if ((rollout_finished_at >= rollout_started_at)); then
  printf -v deployment_field ',"deployment":{"startedAt":%s,"finishedAt":%s,"services":["voiceprint"]}' \
    "$rollout_started_at" "$rollout_finished_at"
fi
printf '{"version":1,"sha":"%s","status":"deployed","digest":"%s"%s%s}\n' \
  "$sha" "$digest" "$previous_field" "$deployment_field" >&3
