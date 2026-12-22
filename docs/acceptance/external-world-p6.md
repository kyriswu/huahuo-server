# 外部世界公共检索 P6 · 跨进程访问与运行验收

2026-12-22，`liuyucheng`，基于 P5 `504ad498`。[检索契约](external-world-retrieval.md) · [多跳策略](external-world-sag2.md) · [实采基线](external-world-p5.md)

**已完成本机隔离环境中的跨进程检索和引用回读。** 在原有 API 进程中增加可选的双向 TLS 监听。调用方通过独立证书访问，只能读取获准平台的公开作品。默认关闭，无新常驻服务、业务表和 App 接口。共享测试环境、生产环境和实际 Agent 都未改动。

## 1. 服务边界

```mermaid
flowchart LR
  subgraph clients["独立服务进程"]
    A["检索调用方"]
    B["获准使用 Jev 的研究服务"]
  end
  subgraph api["花火 api-server"]
    T["内网 HTTPS 监听<br/>校验客户端证书链"]
    G["按叶证书指纹读取授权<br/>服务名、平台、Jev 权限"]
    Q["检索<br/>请求平台与授权取交集"]
    R["引用回读<br/>重新校验平台和撤回"]
    S["关键词召回、原文核验<br/>按需重排与补搜"]
  end
  M[("Manticore<br/>目录、原文、索引")]
  J["Jev"]
  A --> T
  B --> T
  T --> G
  G --> Q --> S
  G --> R
  S --> M
  R --> M
  S -->|授权、开关及策略均允许| J
```

- [标准 API 组装](../../src/apps/api-server.ts)从只读目录加载授权，沿用 [内部路由](../../src/modules/external-world/search/internal-routes.ts)和 [WorldSearchService](../../src/modules/external-world/search/service.ts)。外部世界检索和回读无 PG 业务查询。API 本身仍需要既有 PostgreSQL、Redis 等依赖才能启动。
- [内网监听](../../src/http/world-mtls.ts)使用 [Node TLS](https://nodejs.org/api/tls.html#tlscreateserveroptions-secureconnectionlistener) 的客户端证书验证，额外校验本监听接受的连接、客户端叶证书有效期和 SHA-256 指纹。每个请求重新确定授权。服务身份专用于世界数据读取，不代入用户或任务身份。
- 只接收 `POST /internal/v1/world/search` 和 `POST /internal/v1/world/citations/read`。私有端口的其他 HTTP 路径返回 404。普通业务端口无法取得此连接身份。未开启时两条路由未注册，开启后普通 HTTP 请求被拒绝。请求头、证书主题名、JWT、来源 IP 均不授予服务权限。
- 请求体上限 8 KiB。客户端不得声明服务名、授权或表名。有效但无交集的平台查询返回空结果。越权、已撤回及不匹配的引用返回 404。无有效客户端证书时 TLS 握手失败，受信 CA 签发但未获授权的证书返回 403。客户端应处理非 2xx、`partial` 和 `degraded`，不得把失败当作没有命中。

## 2. 调用方接入

服务端和调用方各自持有自己的私钥。证书由部署环境提供，私钥、真实证书及授权清单均不提交。服务端证书的 SAN 应包含调用方实际使用的内网服务名或 IP。

| API 只读目录 | 内容 |
| --- | --- |
| `server.pem` | 服务端叶证书及中间链 |
| `server-key.pem` | 仅 API 可读取的服务端私钥 |
| `clients-ca.pem` | 验证受信调用方的 CA |
| `workloads.json` | 服务与平台授权，示例见下 |

```json
[
  {
    "workload": "research-agent",
    "platforms": ["bilibili", "douyin"],
    "allowJev": false,
    "fingerprints": ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"]
  }
]
```

用实际客户端叶证书指纹替换示例值。可用 `openssl x509 -in client.pem -noout -fingerprint -sha256` 读取等号右侧的值。支持冒号分隔和连续十六进制，大小写均可。每个服务配 1–4 个指纹，允许新旧证书重叠。重复服务名、重复指纹、空平台、未知字段、凭据不全、端口冲突等配置错误会阻止启动。省略 `allowJev` 时默认无模型权限。

| API 配置 | 首次启用建议 |
| --- | --- |
| `WORLD_SEARCH_ENABLED` | `true`，提供三张表的只读 Manticore 连接 |
| `WORLD_SEARCH_MANTICORE_URL`、`WORLD_SEARCH_MANTICORE_TOKEN` | 单独配置 API 只读身份，避免复用 Worker 写令牌 |
| `WORLD_SEARCH_MTLS_ENABLED` | `true`，默认为 `false` |
| `WORLD_SEARCH_MTLS_HOST`、`WORLD_SEARCH_MTLS_PORT` | 直接启动默认为 `127.0.0.1:9443`。Compose 默认在容器内绑定 `0.0.0.0:9443`，未映射宿主端口 |
| `WORLD_SEARCH_MTLS_DIR` | 直接启动传绝对目录。Compose 默认将宿主 `.local/world-mtls` 只读挂载到 API 的 `/run/huahuo/world-mtls`，可用该变量指定宿主目录 |
| `WORLD_SAG2_ENABLED` | 首次验证用 `false`。只开放普通检索和回读 |

调用方只需 `server-ca.pem`、`client.pem` 和 `client-key.pem`。以下命令在能解析内网服务名的调用方环境执行，替换为实际地址、证书目录及已入库的测试词。[验收脚本](../../scripts/world-search-smoke.mjs)只执行关键词检索和一次引用回读，比较正文、作品号、位置和摘要。未命中或校验不一致时以非零码退出，输出不含原文。

```sh
export WORLD_SEARCH_ORIGIN=https://api-server:9443
export WORLD_SEARCH_CLIENT_DIR=/run/huahuo/client
export WORLD_SEARCH_SMOKE_QUERY=测试作品关键词
node scripts/world-search-smoke.mjs
```

应用对同一 HTTPS 地址先提交检索请求，再将命中证据的 `citation` 对象原样作为第二次请求体。以下示例使用带服务证书的 curl 客户端和 jq。

```sh
world_request() {
  curl --silent --show-error --fail --max-time 12 \
    --cacert "$WORLD_SEARCH_CLIENT_DIR/server-ca.pem" \
    --cert "$WORLD_SEARCH_CLIENT_DIR/client.pem" --key "$WORLD_SEARCH_CLIENT_DIR/client-key.pem" \
    -H 'Content-Type: application/json' --data-binary @- "$WORLD_SEARCH_ORIGIN/internal/v1/world/$1"
}
result=$(printf '%s' '{"query":"发球机","strategy":"direct","limit":5}' | world_request search) &&
citation=$(printf '%s' "$result" | jq -ce '.data.items[0].evidence[0].citation // empty') &&
printf '%s' "$citation" | world_request citations/read
```

需要多跳时同时满足服务授权 `allowJev=true`、API 模型已配置、`WORLD_SAG2_ENABLED=true` 和请求 `strategy=sag2`。建议 `WORLD_SAG2_MAX_HOPS=1`。无 Jev 授权时实际走 `direct`，有命中时报告 `degraded / disabled`。调用方须检查 `executedStrategy`，不能从请求参数推断模型是否执行。

## 3. 运行与回滚

- 授权和证书启动时加载。轮换时先在同一授权条目加入新指纹，滚动重启 API 并验证新客户端，再移除旧指纹并重启。紧急撤权需让所有持有旧配置的实例退出。服务停止接单后关闭监听，已有请求按进程原有排空时限收尾。
- 停止模型调用可关闭 `WORLD_SAG2_ENABLED`。只保留 P3 重排可设 `WORLD_SAG2_MAX_HOPS=0`。仅关闭跨进程访问可设 `WORLD_SEARCH_MTLS_ENABLED=false`。修改后重启 API。无需重建索引或停采。
- [监控指标](../../src/plugins/metrics.ts)沿用现有 Prometheus 入口。用 `world_mtls_handshake_failures_total` 排查连接失败，用两条内部路由的 `http_requests_total` 排查 403/404。用 `world_search_requests_total` 区分实际策略、状态及停止原因，用 `world_search_duration_seconds` 看耗时。成本关注 `world_jev_batches_total`、`world_jev_tokens_total` 和 `world_jev_unknown_usage_total`，未知用量需与供应商对账。标签不记录调用方证书、题目、原文、作品号或 URL。
- Worker 用 `world_jobs_total` 统计发现和单篇任务的处理结果。一次任务处理完成可能没有新增作品。`world_changes_total` 在事件事务提交后计数，按平台观察新增作品、正文就绪和撤回。正文就绪到索引切换有时间差。精确对账以 PG 的 `world_changes` 为准。以下只读检查供有相应权限的维护角色按需使用，避免在每次检索时查询任务表。

```sql
SELECT next_action, count(*) AS due_count, min(due_at) AS oldest_due
FROM world_ingest_items
WHERE next_action NOT IN ('idle','blocked') AND due_at <= now()
  AND (lease_until IS NULL OR lease_until <= now())
GROUP BY next_action;

SELECT last_error_code, count(*) FROM world_ingest_items
WHERE next_action='blocked' AND revoked_at IS NULL GROUP BY last_error_code;
```

按平台对照新增、失败与积压，另在存储环境检查 Manticore 三表容量和磁盘余量。出现越权、撤回泄漏或原文不一致时停止相关入口并核验目录、原文和变更游标。

## 4. 验收证据

- [真实进程测试](../../tests/integration/world-mtls.test.ts)用独立 Node 进程启动标准 API 入口，使用临时测试 CA 和独立的 PostgreSQL、Redis、Manticore。另一进程运行验收脚本。覆盖缺证书、同一签发者且同名但未授权、伪造头、重叠指纹、越权平台、越权回读、撤回、普通端口拒绝、非目标路由及 SIGTERM 收尾。
- [采集到引用](../../tests/integration/world-ingest.test.ts)从测试库三级主题出发，经过搜索、媒体及转写适配、并发处理、原文和索引落库、HTTPS 检索及回读。外部平台、音频与 Jev 使用受控响应。核验模型调用次数、去重事件计数、Token 和排空。该用例直接驱动 Worker 处理器，尚未替代真实调度周期和长期运行验证。
- 实采回放使用 [P5 冻结语料](external-world-p5.md) 138 篇，150 题，5 路并发，关闭 Jev。首次在混有其他测试作品的库中以简化元数据和时间条件隔离，完整覆盖为 108/135，44 题证据位置与 P5 不同。该次同时改变了背景语料和装载条件，不能将差异单独归因于某一项。
- 再次确认初始分块数为 0 并按 P5 摘要还原作品号、原始时间、标题、正文和主题。**同库 150 题的 HTTPS 响应数据与进程内调用逐题完全一致**，全部标注位置与 P5 A 组相同，完整覆盖 111/135，另有 15 道无答案题。1,500 条引用均经 HTTPS 回读一致。客户端检索 P50 为 9.21 ms，P95 为 69.17 ms，计时包含网络、握手与序列化，排除额外回读。该批次还做同库直连对照，不能推算独立服务容量。实采和临时复跑工具仅留在本机忽略目录。
- Node 26.11.0、pnpm 10.15.1。单元与契约 151 个文件 1,992 项通过，`node scripts/integration.mjs --external-world` 常规隔离集成 11 个文件 85 项通过。类型、lint、服务端编译、Compose 配置及只读挂载隔离检查通过。CodeGraph 复核了 API 组装、内部路由、检索与 Worker 调用链。
- `bash scripts/world-restore-pg.sh` 与 `node --import tsx scripts/world-restore-manticore.mjs` 在独立禁网临时容器通过。PG 行、序号、角色和缺口检查通过，Manticore 恢复后旧引用、跨段原文、重建与撤回验证通过。没有操作既有数据卷。

**仍待验收**　共享环境服务身份发放和首次真实调用方联调、长期真实采集与实际存储告警、目标环境备份恢复、P5 独立人工复核及实体隔离留出集。本次未开放生产流量，未使用生产付费服务。
