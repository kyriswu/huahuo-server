#!/usr/bin/env bash
set +x
set -euo pipefail
: "${ZILLIZ_ENDPOINT:?Set ZILLIZ_ENDPOINT}"
: "${ZILLIZ_DATABASE:?Set ZILLIZ_DATABASE}"
: "${ZILLIZ_TOKEN:?Set ZILLIZ_TOKEN}"
case "$ZILLIZ_ENDPOINT" in https://*) ;; *) echo "HTTPS endpoint required" >&2; exit 1 ;; esac
case "$ZILLIZ_TOKEN" in *$'\r'*|*$'\n'*) echo "Invalid token format" >&2; exit 1 ;; esac
export ZILLIZ_ENDPOINT ZILLIZ_DATABASE ZILLIZ_TOKEN

# The read-only application image has the project's Node SDK but no curl or jq.
if ! command -v curl >/dev/null || ! command -v jq >/dev/null; then
  exec node --input-type=commonjs <<'NODE'
const { MilvusClient } = require('@zilliz/milvus2-sdk-node');
const { ZILLIZ_ENDPOINT, ZILLIZ_TOKEN: token, ZILLIZ_DATABASE: database } = process.env;
const endpoint = new URL(ZILLIZ_ENDPOINT);
if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw new Error('Invalid HTTPS endpoint');
let client;
async function verify() {
  const response = await fetch(new URL('/v2/vectordb/collections/list', endpoint), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dbName: database }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.code !== 0 || !Array.isArray(body.data)) {
    const message = String(body?.message ?? '').toLowerCase();
    let reason = 'Unexpected API response';
    if (/ip.*(not allowed|whitelist|allowlist|denied)/.test(message)) reason = 'Network access denied';
    else if (response.status === 401 || /invalid token|authentication fail/.test(message)) reason = 'Invalid credential';
    else if (/database.*(not found|not exist)|database not found/.test(message)) reason = 'Database not found';
    else if (response.status === 403 || /permission|privilege|not authorized/.test(message)) reason = 'Permission denied';
    console.error(reason, 'HTTP', response.status, 'API', Number.isInteger(body?.code) ? body.code : 'unknown');
    process.exitCode = 1;
    return;
  }
  client = new MilvusClient({ address: endpoint.host, ssl: true, token, database, timeout: 10000, maxRetries: 0, logLevel: 'silent' });
  await client.connectPromise;
  const result = await client.showCollections({ db_name: database, timeout: 10000 });
  if (String(result.status?.error_code) !== 'Success' || Number(result.status?.code ?? 0) !== 0 || !Array.isArray(result.collection_names)) {
    throw new Error('SDK_LIST_FAILED');
  }
  console.log(JSON.stringify({ connected: true, collectionCount: body.data.length, sdkCollectionCount: result.collection_names.length }));
}
verify().catch(error => {
  const code = String(error.cause?.code ?? error.code ?? error.name);
  let reason = 'Connection verification failed';
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) reason = 'DNS lookup failed';
  else if (/TIMEOUT|TimeoutError|ETIMEDOUT|DEADLINE_EXCEEDED/i.test(code) || code === '4') reason = 'Network timeout';
  else if (/TLS|CERT|SSL|VERIFY_LEAF/.test(code)) reason = 'TLS verification failed';
  else if (client) reason = 'SDK collection list failed after successful REST verification';
  console.error(reason);
  process.exitCode = 1;
}).finally(async () => { if (client) await client.closeConnection(); });
NODE
fi

payload=$(jq -nc --arg db "$ZILLIZ_DATABASE" '{dbName:$db}')
# Supply the header on stdin so the token is absent from the curl command line.
if raw=$(printf 'Authorization: Bearer %s\n' "$ZILLIZ_TOKEN" |
  curl --disable --silent --proto '=https' --max-time 10 --request POST \
    --header @- --header 'Content-Type: application/json' --data "$payload" \
    --write-out $'\n%{http_code}' "${ZILLIZ_ENDPOINT%/}/v2/vectordb/collections/list"); then
  status=${raw##*$'\n'}
else
  rc=$?
  case "$rc" in
    5|6) reason='DNS lookup failed' ;;
    28) reason='Network timeout' ;;
    35|51|58|60|77|83|90|91) reason='TLS verification failed' ;;
    *) reason="Network connection failed (curl $rc)" ;;
  esac
  echo "$reason" >&2
  exit 1
fi
printf '%s' "${raw%$'\n'*}" | jq -ces --arg http "$status" '
  if length == 1 then .[0] else null end |
  if ($http|startswith("2")) and .code == 0 and (.data|type) == "array" then
    {connected:true, collectionCount:(.data|length)}
  else
    ((.message // "")|tostring|ascii_downcase) as $m |
    (if ($m|test("ip.*(not allowed|whitelist|allowlist|denied)")) then "Network access denied"
     elif $http=="401" or ($m|test("invalid token|authentication fail")) then "Invalid credential"
     elif ($m|test("database.*(not found|not exist)")) then "Database not found"
     elif $http=="403" or ($m|test("permission|privilege|not authorized")) then "Permission denied"
     else "Unexpected API response" end) as $reason |
    error($reason + " (HTTP " + $http + ", API " + (if (.code|type)=="number" then (.code|tostring) else "unknown" end) + ")")
  end'
