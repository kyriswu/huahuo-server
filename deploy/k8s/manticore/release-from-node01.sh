#!/bin/bash
# Independent operator release; run on the verified test Node01.
set -euo pipefail
umask 077
fail() { printf 'manticore: %s\n' "$*" >&2; exit 1; }
[[ $# == 1 && "$1" =~ ^[a-f0-9]{40}$ ]] || fail 'expected reviewed test commit SHA'
sha=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(git -C "$here" rev-parse --show-toplevel)
context=${HUAHUO_TEST_ACK_CONTEXT:?Set the authorized test maintenance context}
namespace=ns-applications
name=huahuo-manticore
node=cn-beijing.172.16.71.173
data_dir=/var/lib/container/huahuo-manticore/test
repository=huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server
endpoint=https://nlb-l54zc5eubobvslm0cu.cn-beijing.nlb.aliyuncsslb.com:6443
state_dir=/var/lib/huahuo-manticore-test-release
[[ "$(git -C "$repo" rev-parse HEAD)" == "$sha" ]] || fail 'checkout does not match requested SHA'
[[ -z "$(git -C "$repo" status --porcelain -- deploy/k8s/manticore)" ]] || fail 'component has uncommitted changes'
[[ "$(git -C "$repo" ls-remote --exit-code origin refs/heads/test)" == "$sha"$'\t'refs/heads/test ]] ||
  fail 'release the current reviewed test branch head'

k() { kubectl --context="$context" --namespace="$namespace" --request-timeout=30s "$@"; }
[[ "$(k config view --minify -o jsonpath='{.clusters[0].cluster.server}')" == "$endpoint" ]] ||
  fail 'wrong test ACK API endpoint'
metadata=http://100.100.100.200/latest
token=$(curl --disable --fail --silent --noproxy '*' --connect-timeout 2 --max-time 5 \
  -X PUT -H 'X-aliyun-ecs-metadata-token-ttl-seconds: 60' "$metadata/api/token")
instance=$(printf 'X-aliyun-ecs-metadata-token: %s\n' "$token" |
  curl --disable --fail --silent --noproxy '*' --connect-timeout 2 --max-time 5 -H @- "$metadata/meta-data/instance-id")
unset token
[[ "$instance" == i-2zeaydxol26pp3dxg1ak ]] || fail 'run on test Node01'
k get node "$node" -o json | jq -e '
  .metadata.labels["kubernetes.io/arch"]=="arm64" and
  .spec.unschedulable!=true and any(.status.conditions[]; .type=="Ready" and .status=="True")' >/dev/null ||
  fail 'Node01 is unavailable or has a different architecture'
findmnt --mountpoint /var/lib/container >/dev/null || fail 'Node01 data disk is not mounted'
[[ ! -L /var/lib/container/huahuo-manticore && ! -L "$data_dir" ]] || fail 'unexpected data directory symlink'
mkdir -p -m 0700 "$state_dir"
exec 9>"$state_dir/release.lock"
flock -n 9 || fail 'another Manticore release is running'
scratch=$(mktemp -d "$state_dir/run.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

source=$(cat "$here/image.lock")
[[ "$source" =~ ^docker\.io/manticoresearch/manticore:([0-9]+\.[0-9]+\.[0-9]+)@(sha256:[a-f0-9]{64})$ ]] ||
  fail 'invalid pinned upstream image'
version=${BASH_REMATCH[1]}
digest=${BASH_REMATCH[2]}
image=$repository@$digest
# Copy the exact ARM64 manifest and its blobs to the existing ACR repository.
# A tag provides a human-readable retention reference; the workload uses digest.
tag=$repository:manticore-$version-arm64-${digest:7:12}
if ! docker buildx imagetools inspect "$image" >/dev/null 2>&1; then
  # Node01 already uses this registry mirror. The direct Docker Hub registry
  # is not reachable from this host. Keep the reviewed upstream digest for
  # both transport paths; Buildx and the ACR checks verify the content.
  mirror="docker.devtool.uk/manticoresearch/manticore@$digest"
  if ! timeout 300 docker buildx imagetools create --prefer-index=false --tag "$tag" "$mirror"; then
    timeout 300 docker buildx imagetools create --prefer-index=false --tag "$tag" "$source"
  fi
fi
docker buildx imagetools inspect "$image" >"$scratch/image.txt"
[[ "$(awk '/^Digest:/ {print $2; exit}' "$scratch/image.txt")" == "$digest" ]] || fail 'ACR digest mismatch'
# Ensure the retained tag exists and resolves to the same manifest.
if ! docker buildx imagetools inspect "$tag" >"$scratch/tag.txt" 2>/dev/null; then
  docker buildx imagetools create --prefer-index=false --tag "$tag" "$image"
  docker buildx imagetools inspect "$tag" >"$scratch/tag.txt"
fi
[[ "$(awk '/^Digest:/ {print $2; exit}' "$scratch/tag.txt")" == "$digest" ]] || fail 'ACR tag mismatch'

config_sha=$(cat "$here/manticore.conf" "$here/admin-sql.sh" "$here/bootstrap-auth.sh" | sha256sum | cut -d' ' -f1)
sed -e "s|IMAGE_REF|$image|" -e "s|CONFIG_SHA|$config_sha|" "$here/statefulset.yaml" >"$scratch/statefulset.yaml"
k create configmap "$name-config" --dry-run=client -o yaml \
  --from-file="$here/manticore.conf" --from-file="$here/admin-sql.sh" \
  --from-file="$here/bootstrap-auth.sh" >"$scratch/config.yaml"

existing=$(k get statefulset "$name" --ignore-not-found -o json)
if [[ -n "$existing" ]]; then
  jq -e --arg node "$node" '
    .spec.serviceName=="huahuo-manticore-headless" and .spec.selector.matchLabels["app.kubernetes.io/name"]=="huahuo-manticore"
    and .spec.template.spec.nodeSelector["kubernetes.io/hostname"]==$node
    and any(.spec.template.spec.volumes[]; .persistentVolumeClaim.claimName=="huahuo-manticore-data")' <<<"$existing" >/dev/null ||
    fail 'existing workload has an unexpected storage or scheduling identity'
fi
pv=$(k get pv huahuo-manticore-test-data --ignore-not-found -o json)
if [[ -n "$pv" ]]; then
  jq -e --arg path "$data_dir" --arg node "$node" '
    .spec.local.path==$path and .spec.persistentVolumeReclaimPolicy=="Retain"
    and .spec.claimRef.namespace=="ns-applications" and .spec.claimRef.name=="huahuo-manticore-data"
    and any(.spec.nodeAffinity.required.nodeSelectorTerms[].matchExpressions[];
      .key=="kubernetes.io/hostname" and .operator=="In" and .values==[$node])' <<<"$pv" >/dev/null ||
    fail 'existing PV is not the expected retained Node01 volume'
fi
if [[ -n "$existing" || -n "$pv" ]]; then
  [[ -d "$data_dir" ]] || fail 'existing storage directory is missing'
else
  # Local PV capacity is declarative. Check the real shared filesystem first.
  free_kib=$(df -Pk /var/lib/container | awk 'NR==2 {print $4}')
  [[ "$free_kib" =~ ^[0-9]+$ && "$free_kib" -ge 5242880 ]] || fail 'less than 5 GiB free on the data disk'
  install -d -m 0700 /var/lib/container/huahuo-manticore "$data_dir"
fi

for manifest in "$here/storage.yaml" "$here/resources.yaml" "$scratch/config.yaml" "$scratch/statefulset.yaml"; do
  k apply --dry-run=server -f "$manifest" -o name
done
# Preserve the existing credential. A lost Secret with existing auth data
# requires recovery of the original credential, not generating a replacement.
if [[ -z "$(k get secret "$name-admin" --ignore-not-found -o name)" ]]; then
  [[ ! -s "$data_dir/auth.json" ]] || fail 'existing auth store requires its original Secret'
  openssl rand -hex 32 | tr -d '\n' >"$scratch/admin-password"
  k create secret generic "$name-admin" --from-file="admin-password=$scratch/admin-password" -o name
  rm -- "$scratch/admin-password"
fi
k apply -f "$here/storage.yaml" -o name
k apply -f "$here/resources.yaml" -o name

# Stop the one writer before a configuration or binary upgrade and copy the
# complete on-disk state (including binlog and auth). Do not downgrade
# automatically after an engine has opened a volume in a new format.
if [[ -n "$existing" ]] && ! jq -e --arg image "$image" --arg config "$config_sha" '
  .spec.template.metadata.annotations["huahuo.io/config-sha"]==$config
  and any(.spec.template.spec.containers[]; .name=="manticore" and .image==$image)' <<<"$existing" >/dev/null; then
  backup_dir=${HUAHUO_MANTICORE_BACKUP_DIR:?Set an existing protected backup path before upgrade}
  [[ "$backup_dir" == /* && -d "$backup_dir" && ! -L "$backup_dir" ]] || fail 'invalid backup destination'
  [[ "$(realpath "$backup_dir")" != "$data_dir" && "$(realpath "$backup_dir")" != "$data_dir/"* ]] ||
    fail 'backup destination must be outside the data directory'
  k scale statefulset "$name" --replicas=0
  for ((attempt=0; attempt<90; attempt++)); do
    [[ -z "$(k get pod "$name-0" --ignore-not-found -o name)" ]] && break
    sleep 3
  done
  ((attempt < 90)) || fail 'old pod did not terminate'
  backup=$(mktemp "$backup_dir/manticore-before-${sha:0:12}.XXXXXXXX.tar.gz")
  tar --numeric-owner -C "$data_dir" -czf "$backup" .
  tar -tzf "$backup" >/dev/null
  sync "$backup"
  printf 'Verified offline data archive: %s\n' "$backup"
fi

k apply -f "$scratch/config.yaml" -o name
k apply -f "$scratch/statefulset.yaml" -o name
# kubectl apply may leave an explicitly scaled StatefulSet at zero in some
# field ownership configurations. The desired component is one replica.
k scale statefulset "$name" --replicas=1
kubectl --context="$context" --namespace="$namespace" rollout status statefulset/"$name" --timeout=8m
if [[ -z "$existing" || ! -f "$state_dir/last-release.json" ]]; then
  bash "$here/verify.sh" "$image" --verify-persistence
else
  bash "$here/verify.sh" "$image"
fi
jq -n --arg sha "$sha" --arg image "$image" --arg at "$(date -u +%FT%TZ)" \
  '{version:1,sha:$sha,status:"deployed",image:$image,verifiedAt:$at}' >"$scratch/receipt.json"
mv -- "$scratch/receipt.json" "$state_dir/last-release.json"
cat "$state_dir/last-release.json"
