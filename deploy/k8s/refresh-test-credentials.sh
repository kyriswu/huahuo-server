#!/bin/bash
set +x
set -euo pipefail
umask 077

stage=''
failure=TEST_ACK_CREDENTIAL_INPUT_INVALID
cleanup() {
  local status=$?
  if [[ -n "$stage" ]]; then rm -rf -- "$stage" >/dev/null 2>&1 || status=1; fi
  if (( status != 0 )); then printf '%s\n' "$failure" >&2; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

[[ $# == 3 || $# == 4 ]] || exit 1
region=$1
cluster=$2
destination=$3
context=${4:-huahuo-server-test}
endpoint=https://nlb-l54zc5eubobvslm0cu.cn-beijing.nlb.aliyuncsslb.com:6443
expected_instance=i-2zeaydxol26pp3dxg1ak
service_account=huahuo-server-test-release
[[ "$region" == cn-beijing ]] || exit 1
case "${HUAHUO_RELEASE_ENVIRONMENT:-test}" in
  test) [[ "$cluster" == c9a2fc630daa742ee85b5d0e2e7bbbaac ]] || exit 1 ;;
  production)
    [[ "$cluster" =~ ^c[a-f0-9]{32}$ && "$cluster" != c9a2fc630daa742ee85b5d0e2e7bbbaac ]] || exit 1
    expected_instance=${HUAHUO_PRODUCTION_INSTANCE_ID:?}
    [[ "$expected_instance" =~ ^i-[a-z0-9]{8,64}$ && "$expected_instance" != i-2zeaydxol26pp3dxg1ak ]] || exit 1
    [[ "${HUAHUO_PRODUCTION_ACK_ENDPOINT:?}" =~ ^https://[a-zA-Z0-9.-]+:6443$ && "$HUAHUO_PRODUCTION_ACK_ENDPOINT" != "$endpoint" ]] || exit 1
    endpoint=$HUAHUO_PRODUCTION_ACK_ENDPOINT
    service_account=huahuo-server-production-release
    ;;
  *) exit 1 ;;
esac
[[ "$context" =~ ^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$ ]] || exit 1
[[ "$destination" == /*/${HUAHUO_RELEASE_ENVIRONMENT:-test}-kubeconfig && "$destination" != *'/../'* && "$destination" != *'/./'* ]] || exit 1
directory=${destination%/*}
[[ -d "$directory" && ! -L "$directory" && -O "$directory" && ! -L "$destination" ]] || exit 1
if [[ -e "$destination" ]]; then [[ -f "$destination" && -O "$destination" ]] || exit 1; fi
export ALIBABA_CLOUD_IGNORE_PROFILE=TRUE ALIBABA_CLOUD_CLI_PLUGIN_AUTO_INSTALL=false

failure=TEST_ACK_CREDENTIAL_BUSY
exec 8<"$directory"
flock -n 8 || exit 1
failure=TEST_ACK_CREDENTIAL_WRITE_FAILED
stage=$(mktemp -d "$directory/.refresh.XXXXXXXX")

failure=TEST_ACK_CREDENTIAL_METADATA_FAILED
metadata=http://100.100.100.200/latest
metadata_curl=(curl --disable --fail --silent --noproxy '*' --proto '=http' --connect-timeout 2 --max-time 5 --max-filesize 65536)
metadata_token=$("${metadata_curl[@]}" --request PUT --header 'X-aliyun-ecs-metadata-token-ttl-seconds: 60' "$metadata/api/token" 2>/dev/null)
[[ -n "$metadata_token" && ${#metadata_token} -le 4096 && ! "$metadata_token" =~ [[:cntrl:]] ]] || exit 1
metadata_get() {
  printf 'X-aliyun-ecs-metadata-token: %s\n' "$metadata_token" |
    "${metadata_curl[@]}" --header @- "$metadata/meta-data/$1" 2>/dev/null
}
instance=$(metadata_get instance-id)
failure=TEST_ACK_CREDENTIAL_TARGET_MISMATCH
[[ "$instance" == "$expected_instance" ]] || exit 1
failure=TEST_ACK_CREDENTIAL_METADATA_FAILED
role=$(metadata_get ram/security-credentials/)
[[ "$role" =~ ^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$ && "$role" != . && "$role" != .. ]] || exit 1
metadata_get "ram/security-credentials/$role" >"$stage/sts.json"
unset metadata_token
jq -e 'def credential: type == "string" and length > 0 and (test("[\u0000-\u0020\u007f]") | not);
  .Code == "Success" and (.Expiration | fromdateiso8601) > (now + 120) and
  (.AccessKeyId | credential and startswith("STS.")) and (.AccessKeySecret | credential) and
  (.SecurityToken | credential)' "$stage/sts.json" >/dev/null 2>&1
export ALIBABA_CLOUD_ACCESS_KEY_ID=$(jq -r '.AccessKeyId' "$stage/sts.json")
export ALIBABA_CLOUD_ACCESS_KEY_SECRET=$(jq -r '.AccessKeySecret' "$stage/sts.json")
export ALIBABA_CLOUD_SECURITY_TOKEN=$(jq -r '.SecurityToken' "$stage/sts.json")

failure=TEST_ACK_CREDENTIAL_CLOUD_ACCESS_FAILED
timeout --kill-after=5s 20s aliyun sts GetCallerIdentity --region "$region" --retry-count 0 --yes \
  >"$stage/account.json" 2>/dev/null
failure=TEST_ACK_CREDENTIAL_TARGET_MISMATCH
jq -e '.AccountId == "1472289886746775"' "$stage/account.json" >/dev/null 2>&1

failure=TEST_ACK_CREDENTIAL_CLOUD_ACCESS_FAILED
timeout --kill-after=5s 25s aliyun cs DescribeClusterUserKubeconfig --region "$region" \
  --ClusterId "$cluster" --PrivateIpAddress true --TemporaryDurationMinutes 15 --retry-count 0 --yes \
  >"$stage/cloud.json" 2>/dev/null
failure=TEST_ACK_CREDENTIAL_CONFIG_INVALID
jq -e '(.expiration | fromdateiso8601) > (now + 600) and
  (.config | type == "string" and length > 0 and length <= 65536)' "$stage/cloud.json" >/dev/null 2>&1
jq -r '.config' "$stage/cloud.json" >"$stage/issuer-source"
KUBECTL_KUBERC=false kubectl --kubeconfig "$stage/issuer-source" config view --minify --raw -o json \
  >"$stage/issuer-view.json" 2>/dev/null
# Accept inline certificate credentials only. Never execute a kubeconfig plugin,
# follow a proxy or read certificate/key paths supplied by the API response.
jq -e '(.clusters | length == 1) and (.contexts | length == 1) and (.users | length == 1) and
  (.clusters[0].cluster | .["insecure-skip-tls-verify"] != true and .["proxy-url"] == null and
    (.["certificate-authority-data"] | type == "string" and length > 0)) and
  (.users[0].user | keys == ["client-certificate-data","client-key-data"] and
    all(.[]; type == "string" and length > 0))' "$stage/issuer-view.json" >/dev/null 2>&1
failure=TEST_ACK_CREDENTIAL_TARGET_MISMATCH
jq -e --arg endpoint "$endpoint" '.clusters[0].cluster.server == $endpoint' "$stage/issuer-view.json" >/dev/null 2>&1
jq '{apiVersion:"v1",kind:"Config",
  clusters:[{name:"ack-test",cluster:{server:.clusters[0].cluster.server,
    "certificate-authority-data":.clusters[0].cluster["certificate-authority-data"]}}],
  contexts:[{name:"token-issuer",context:{cluster:"ack-test",user:"token-issuer"}}],
  "current-context":"token-issuer",users:[{name:"token-issuer",user:.users[0].user}]}' \
  "$stage/issuer-view.json" >"$stage/issuer.json"

failure=TEST_ACK_CREDENTIAL_TOKEN_ISSUE_FAILED
printf '%s\n' '{"apiVersion":"authentication.k8s.io/v1","kind":"TokenRequest","spec":{"expirationSeconds":7200}}' |
  KUBECTL_KUBERC=false timeout --kill-after=5s 25s kubectl --kubeconfig "$stage/issuer.json" \
    --request-timeout=20s create \
    --raw=/api/v1/namespaces/ns-applications/serviceaccounts/"$service_account"/token -f - \
    >"$stage/token.json" 2>/dev/null
failure=TEST_ACK_CREDENTIAL_TOKEN_INVALID
jq -e '(.status.token | type == "string" and length <= 16384 and
  test("^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$")) and
  (.status.expirationTimestamp | fromdateiso8601) > (now + 5400) and
  (.status.expirationTimestamp | fromdateiso8601) <= (now + 7500)' "$stage/token.json" >/dev/null 2>&1
jq --arg context "$context" --arg sa "$service_account" --slurpfile token "$stage/token.json" '{apiVersion:"v1",kind:"Config",
  clusters:[{name:"ack-test",cluster:{server:.clusters[0].cluster.server,
    "certificate-authority-data":.clusters[0].cluster["certificate-authority-data"]}}],
  contexts:[{name:$context,context:{cluster:"ack-test",user:$sa,namespace:"ns-applications"}}],
  "current-context":$context,
  users:[{name:$sa,user:{token:$token[0].status.token}}]}' \
  "$stage/issuer.json" >"$stage/candidate"

failure=TEST_ACK_CREDENTIAL_VERIFY_FAILED
kube=(timeout --kill-after=5s 20s kubectl --kubeconfig "$stage/candidate" --context="$context"
  --namespace=ns-applications --request-timeout=15s)
KUBECTL_KUBERC=false "${kube[@]}" auth whoami -o json >"$stage/identity.json" 2>/dev/null
jq -e --arg sa "$service_account" '.status.userInfo.username == ("system:serviceaccount:ns-applications:" + $sa)' \
  "$stage/identity.json" >/dev/null 2>&1
[[ $(KUBECTL_KUBERC=false "${kube[@]}" auth can-i get deployment/huahuo-api 2>/dev/null) == yes ]] || exit 1

if [[ "${HUAHUO_RELEASE_ENVIRONMENT:-test}" == production && -n "${DOCKER_CONFIG:-}" ]]; then
  failure=TEST_ACK_CREDENTIAL_ACR_FAILED
  [[ "$DOCKER_CONFIG" == /var/lib/huahuo-production-ack/registry.???????? && -d "$DOCKER_CONFIG" &&
     -O "$DOCKER_CONFIG" && ! -L "$DOCKER_CONFIG" && ! -e "$DOCKER_CONFIG/config.json" ]] || exit 1
  repository=${HUAHUO_PRODUCTION_ACR_REPOSITORY:?}
  [[ "$repository" == huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server &&
     "${HUAHUO_PRODUCTION_ACR_INSTANCE:?}" =~ ^cri-[a-z0-9]+$ ]] || exit 1
  scope=(--endpoint "cr.$region.aliyuncs.com" --RegionId "$region" --InstanceId "$HUAHUO_PRODUCTION_ACR_INSTANCE")
  aliyun cr GetRepository "${scope[@]}" --RepoNamespaceName huahuo --RepoName huahuo-server 2>/dev/null |
    jq -e '.IsSuccess and .RepoType=="PRIVATE" and .RepoStatus=="NORMAL"' >/dev/null
  aliyun cr GetAuthorizationToken "${scope[@]}" --ExpiresInHours 1 2>/dev/null |
    jq -e --arg registry "${repository%%/*}" '
      select(.IsSuccess==true and .ExpireTime > (now*1000) and
        (.TempUsername | length>0) and (.AuthorizationToken | length>0)) |
      {auths:{($registry):{auth:((.TempUsername+":"+.AuthorizationToken)|@base64)}}}
    ' >"$DOCKER_CONFIG/config.json"
fi

failure=TEST_ACK_CREDENTIAL_WRITE_FAILED
chmod 0600 "$stage/candidate"
mv -f -- "$stage/candidate" "$destination"
printf '%s\n' TEST_ACK_CREDENTIAL_REFRESHED
