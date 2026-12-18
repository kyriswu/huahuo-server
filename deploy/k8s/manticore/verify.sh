#!/bin/bash
set -euo pipefail
umask 077
context=${HUAHUO_TEST_ACK_CONTEXT:?Set the authorized test maintenance context}
name=huahuo-manticore
namespace=ns-applications
node=cn-beijing.172.16.71.173
image=${1:?Pass the expected ACR image digest}
[[ "$image" =~ ^huahuoai-docker-hub-registry-vpc\.cn-beijing\.cr\.aliyuncs\.com/huahuo/huahuo-server@sha256:[a-f0-9]{64}$ ]] || exit 1
[[ $# == 1 || ( $# == 2 && "$2" == --verify-persistence ) ]] || exit 1
k() { kubectl --context="$context" --namespace="$namespace" --request-timeout=30s "$@"; }
[[ "$(k config view --minify -o jsonpath='{.clusters[0].cluster.server}')" == https://nlb-l54zc5eubobvslm0cu.cn-beijing.nlb.aliyuncsslb.com:6443 ]] || exit 1
sql() { k exec "$name-0" -c manticore -- bash /etc/huahuo-manticore/admin-sql.sh "$@"; }
check() {
  k get pvc "$name-data" -o json | jq -e '.status.phase=="Bound" and .spec.volumeName=="huahuo-manticore-test-data"' >/dev/null
  k get pod "$name-0" -o json | jq -e --arg node "$node" --arg image "$image" '
    .spec.nodeName==$node and .status.phase=="Running"
    and any(.status.conditions[]; .type=="Ready" and .status=="True")
    and any(.spec.containers[]; .name=="manticore" and .image==$image
      and .resources.requests=={"cpu":"100m","memory":"384Mi"}
      and .resources.limits=={"cpu":"500m","memory":"1Gi"})' >/dev/null
  # EndpointSlice reconciliation can lag Pod Ready by a few seconds.
  for ((attempt=0; attempt<20; attempt++)); do
    if k get endpointslices -l "kubernetes.io/service-name=$name" -o json | jq -e '
      any(.items[]?; any(.endpoints[]?; .targetRef.name=="huahuo-manticore-0" and .conditions.ready==true)
        and any(.ports[]?; .port==9308))' >/dev/null; then
      break
    fi
    sleep 2
  done
  ((attempt < 20))
  [[ "$(sql -e 'SELECT 1')" == 1 ]]
  # A loopback anonymous SQL connection must be denied once bootstrapped.
  if k exec "$name-0" -c manticore -- mysql --protocol=TCP --ssl-mode=DISABLED \
      --host=127.0.0.1 --port=9306 --user=anonymous --connect-timeout=2 -e 'SELECT 1' >/dev/null 2>&1; then
    printf 'Anonymous Manticore query unexpectedly succeeded.\n' >&2
    exit 1
  fi
}
check
probe=$name-release-probe-$(openssl rand -hex 4)
# Probe the Service from a separately scheduled, explicitly admitted Pod.
# No administrator credential is needed to verify an HTTP 401 over cluster DNS.
command='exec 3<>/dev/tcp/huahuo-manticore.ns-applications.svc.cluster.local/9308; printf "POST /sql?mode=raw HTTP/1.1\r\nHost: huahuo-manticore\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 16\r\nConnection: close\r\n\r\nquery=SELECT%%201" >&3; IFS= read -r status <&3; [[ "$status" == "HTTP/1.1 401 Unauthorized"* ]]'
jq -n --arg name "$probe" --arg image "$image" --arg node "$node" --arg command "$command" '
  {apiVersion:"v1",kind:"Pod",metadata:{name:$name,namespace:"ns-applications",
    labels:{"huahuo.io/manticore-client":"true"}},
    spec:{restartPolicy:"Never",activeDeadlineSeconds:90,automountServiceAccountToken:false,
      enableServiceLinks:false,nodeSelector:{"kubernetes.io/hostname":$node},
      imagePullSecrets:[{name:"acr-credential-secret-aggregation"}],
      containers:[{name:"probe",image:$image,command:["timeout","10","bash","-ec",$command],
        resources:{requests:{cpu:"10m",memory:"32Mi"},limits:{cpu:"100m",memory:"128Mi"}}}]}}' |
  k create -f - -o name
trap 'k delete pod "$probe" --ignore-not-found --wait=false >/dev/null' EXIT
kubectl --context="$context" --namespace="$namespace" wait "pod/$probe" \
  --for=jsonpath='{.status.phase}'=Succeeded --timeout=100s
k delete pod "$probe" --wait=false -o name
trap - EXIT
if [[ $# == 2 ]]; then
  # Unique synthetic table owned by this verification only.
  table=huahuo_deployment_probe_$(openssl rand -hex 8)
  old_uid=$(k get pod "$name-0" -o jsonpath='{.metadata.uid}')
  sql -e "CREATE TABLE $table (title text) rt_mem_limit='16M'"
  sql -e "INSERT INTO $table (id,title) VALUES (1,'manticore persistent probe')"
  [[ "$(sql -e "SELECT id FROM $table WHERE MATCH('persistent')")" == 1 ]]
  k rollout restart statefulset "$name"
  kubectl --context="$context" --namespace="$namespace" rollout status statefulset/"$name" --timeout=8m
  [[ "$(k get pod "$name-0" -o jsonpath='{.metadata.uid}')" != "$old_uid" ]]
  check
  [[ "$(sql -e "SELECT id FROM $table WHERE MATCH('persistent')")" == 1 ]]
  sql -e "DROP TABLE $table"
  printf 'Persistence verified across Pod replacement.\n'
fi
printf 'Manticore Pod, volume, Service DNS/HTTP, authentication and resource limits verified.\n'
