#!/usr/bin/env bash
# Invoked from the protected main archive after the outer Node01 source and CI checks.
set -euo pipefail
umask 077

fail() { printf 'audio extractor: %s\n' "$*" >&2; exit 1; }
[[ $# == 1 && "$1" =~ ^[a-f0-9]{40}$ ]] || fail 'expected one full lowercase Git SHA'
sha=$1
now=$(date +%s)
started_at=${HUAHUO_TEST_RELEASE_STARTED_AT:-$now}
exec 3>&1
stage=preflight
confirmed_digest=null
scratch=
finish() {
  local status=$?
  trap - EXIT
  if ((status != 0)); then
    printf '{"version":1,"lane":"audio-extractor","sha":"%s","status":"failed","stage":"%s","digest":%s}\n' \
      "$sha" "$stage" "$confirmed_digest" >&3
  fi
  if [[ -n "$scratch" ]]; then rm -rf -- "$scratch" || true; fi
  exit "$status"
}
trap finish EXIT

source_dir=${HUAHUO_TEST_SOURCE_CHECKOUT:?Set the dedicated Server Git checkout}
context=${HUAHUO_TEST_ACK_CONTEXT:?Set the verified test ACK context}
repository=${HUAHUO_TEST_ACR_REPOSITORY:?Set the existing ACR repository}
platform=${HUAHUO_TEST_BUILD_PLATFORM:?Set the fixed Node01 build platform}
[[ "$repository" == huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server ]] ||
  fail 'expected the existing Beijing ACR VPC repository'
[[ "$platform" == linux/arm64 ]] || fail 'expected the test ACK arm64 build platform'
[[ "$started_at" =~ ^[1-9][0-9]{9}$ && "$started_at" -le "$now" ]] ||
  fail 'invalid fixed release start time'
host_deadline=$((started_at + 5100))
require_rollout_budget() {
  local current_time
  current_time=$(date +%s)
  ((host_deadline - current_time >= 780)) || fail 'insufficient fixed command time for extractor rollout'
}

arch=${platform#linux/}
name=huahuo-audio-extractor
deployment=deployment.apps/$name
claim=persistentvolumeclaim/$name-data
state_dir=${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}/audio-extractor

mkdir -p -- "$state_dir"
# Keep fd 9 open for the outer test release lock.
exec 8>"$state_dir/deploy.lock"
flock -w 60 8 || fail 'another audio extractor release is running'
scratch=$(mktemp -d "$state_dir/run.XXXXXX")
log=$(mktemp "$state_dir/verify.$sha.XXXXXX")
exec >"$log" 2>&1

k() { kubectl --context="$context" --namespace=ns-applications --request-timeout=12s "$@"; }
git_source() { git -C "$source_dir" "$@"; }
case "$(git_source remote get-url origin)" in
  https://github.com/kyriswu/huahuo-server|https://github.com/kyriswu/huahuo-server.git|git@github.com:kyriswu/huahuo-server.git|ssh://git@github.com/kyriswu/huahuo-server.git) ;;
  *) fail 'unexpected source repository';;
esac
verify_tip() {
  [[ "$(git_source ls-remote --exit-code origin refs/heads/test)" == "$sha"$'\t'refs/heads/test ]] ||
    fail 'test branch tip changed'
}

check_deployment() {
  k get "$deployment" -o json >"$scratch/deployment.json" || fail 'pre-provision the extractor Deployment'
  jq -e --arg name "$name" --arg arch "$arch" --arg repo "$repository" '
    def selector: {"app.kubernetes.io/name":$name};
    .spec as $deployment | .spec.template.spec as $pod | $pod.containers[0] as $container
    | (.metadata.resourceVersion | strings | length>0)
    and $deployment.strategy.type=="Recreate" and ($deployment.replicas==0 or $deployment.replicas==1)
    and ($deployment.paused // false | not)
    and $deployment.selector.matchLabels==selector
    and $deployment.template.metadata.labels["app.kubernetes.io/name"]==$name
    and ($pod.nodeSelector["alibabacloud.com/nodepool-id"] | strings
      | .!="REPLACE_WITH_VERIFIED_PERMANENT_POOL" and test("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$"))
    and $pod.nodeSelector["kubernetes.io/arch"]==$arch
    and $pod.nodeSelector["kubernetes.io/os"]=="linux"
    and $pod.serviceAccountName=="sa-huahuo-server"
    and $pod.automountServiceAccountToken==false
    and ($pod.containers|length)==1 and $container.name=="extractor"
    and (($deployment.replicas==0 and $container.image=="example.invalid/huahuo-audio-extractor:bootstrap")
      or ($container.image | startswith($repo+"@") and (split("@")[1] | test("^sha256:[0-9a-f]{64}$"))))
    and $container.readinessProbe.httpGet.path=="/readyz" and $container.readinessProbe.httpGet.port=="http"
    and ([$container.ports[]? | select(.name=="http" and .containerPort==8080)] | length)==1
  ' "$scratch/deployment.json" >/dev/null || fail 'extractor Deployment strategy, image, scheduling or probe does not match'
  jq -e --arg name "$name" '
    .spec.template.spec | .containers[0] as $container
    | any($container.volumeMounts[]?; .name=="data" and .mountPath=="/data" and .readOnly!=true)
    and any($container.volumeMounts[]?; .name=="clients" and .mountPath=="/run/extractor" and .readOnly==true)
    and any($container.env[]?; .name=="CLIENTS_FILE" and .value=="/run/extractor/clients.json")
    and any(.volumes[]?; .name=="data" and .persistentVolumeClaim.claimName==($name+"-data")
      and .persistentVolumeClaim.readOnly!=true)
    and any(.volumes[]?; .name=="clients" and .secret.secretName==($name+"-clients") and .secret.optional!=true)
  ' "$scratch/deployment.json" >/dev/null || fail 'extractor Deployment does not mount the expected storage and Secret'
}

check_resources() {
  check_deployment
  k get "service/$name" -o json | jq -e --arg name "$name" '
    .spec.type=="ClusterIP" and .spec.selector=={"app.kubernetes.io/name":$name}
    and (.spec.externalIPs // [] | length)==0
    and (.spec.ports|length)==1 and .spec.ports[0].name=="http"
    and .spec.ports[0].port==8080 and .spec.ports[0].targetPort=="http"
  ' >/dev/null || fail 'pre-provision the extractor ClusterIP Service'
  k get "$claim" -o json | jq -e '
    .status.phase=="Bound" and (.spec.volumeMode // "Filesystem")=="Filesystem"
    and (.spec.accessModes==["ReadWriteOnce"] or .spec.accessModes==["ReadWriteOncePod"])
  ' >/dev/null || fail 'pre-provision the extractor data PVC and verify it is Bound'
}

verify_tip
stage=authorization
for resource in "$deployment" "service/$name" "$claim"; do
  k auth can-i get "$resource" --quiet || fail "release identity cannot read $resource"
done
k auth can-i patch "$deployment" --quiet || fail 'release identity cannot patch the extractor Deployment'
stage=preflight
check_resources
require_rollout_budget

stage=build
tag=$repository:audio-extractor-$sha
git_source archive --format=tar "${sha}:services/audio-extractor" |
  docker buildx build --platform "$platform" --target production --progress=plain --push \
    --label "org.opencontainers.image.revision=$sha" --tag "$tag" --metadata-file "$scratch/build.json" -
digest=$(jq -er '."containerimage.digest" | strings | select(test("^sha256:[a-f0-9]{64}$"))' "$scratch/build.json")
docker buildx imagetools inspect "$tag" >"$scratch/inspect"
remote_digest=$(awk '/^Digest:/ && !seen {print $2; seen=1}' "$scratch/inspect")
[[ "$remote_digest" == "$digest" ]] || fail 'registry tag and build digest disagree'
printf -v confirmed_digest '"%s"' "$digest"
image=$repository@$digest

stage=preflight
verify_tip
check_resources
jq -c --arg image "$image" '
  [
    {op:"test",path:"/metadata/resourceVersion",value:.metadata.resourceVersion},
    {op:"replace",path:"/spec/template/spec/containers/0/image",value:$image},
    {op:"replace",path:"/spec/replicas",value:1}
  ]
' "$scratch/deployment.json" >"$scratch/patch.json"

stage=rollout
k patch "$deployment" --type=json --patch-file "$scratch/patch.json" --dry-run=server -o name
verify_tip
require_rollout_budget
k patch "$deployment" --type=json --patch-file "$scratch/patch.json" -o json >"$scratch/updated.json"
generation=$(jq -er '.metadata.generation | numbers | select(.>=1)' "$scratch/updated.json")
uid=$(jq -er '.metadata.uid | strings | select(length>0)' "$scratch/updated.json")
deadline=$((SECONDS + 720))
while ((SECONDS < deadline)); do
  if k get "$deployment" -o json >"$scratch/observed.json"; then
    jq -e --argjson generation "$generation" --arg uid "$uid" '
      .metadata.generation==$generation and .metadata.uid==$uid
    ' "$scratch/observed.json" >/dev/null || fail 'Deployment changed during the rollout'
    if jq -e --arg image "$image" --argjson generation "$generation" '
      .status.observedGeneration==$generation and .spec.replicas==1 and .status.replicas==1
      and .status.availableReplicas==1 and .status.readyReplicas==1 and .status.updatedReplicas==1
      and ([.spec.template.spec.containers[] | select(.name=="extractor" and .image==$image)] | length)==1
    ' "$scratch/observed.json" >/dev/null; then
      printf '{"version":1,"lane":"audio-extractor","sha":"%s","status":"deployed","digest":"%s"}\n' \
        "$sha" "$digest" >"$scratch/release.json"
      mv -- "$scratch/release.json" "$state_dir/last-release.json"
      cat "$state_dir/last-release.json" >&3
      exit 0
    fi
    if jq -e --argjson generation "$generation" '
      .status.observedGeneration==$generation
      and any(.status.conditions[]?; .type=="Progressing" and .reason=="ProgressDeadlineExceeded")
    ' "$scratch/observed.json" >/dev/null; then
      fail 'Deployment exceeded its progress deadline'
    fi
  fi
  sleep 5
done
fail 'extractor Deployment did not become available'
