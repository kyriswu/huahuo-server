# 入库、索引与现有查询实现

搜索功能确定需要，现有技术实现保留；业务范围、交互和具体细节尚未确定。本文只说明代码现状，不要求未来沿用当前API、参数、分类、排序或预算。见[需求边界](search-status.md)。

## 当前入库链路

| 来源 | 检索模式 | 存储目标 |
| --- | --- | --- |
| 文件资产与聊天附件解析 | keyword | Manticore `huahuo_file_document_chunks_v1` |
| 音频、图片、自由创作、链接等资产正文 | hybrid | Milvus `huahuo_kb_content_asset_hybrid_chunks` |

普通资产使用 Qwen3.7 Embedding Flash 的 1024 维 FP16 向量及应用侧稀疏向量。文件使用共享解析任务、Manticore 分片及关键词检索，PostgreSQL 保存文件摘要和版本引用。

## 当前查询接口

- `/api/v1/content-assets/search` 按资产返回命中。
- `/api/v1/rag/query`、`/api/v1/kb/content-assets/query` 与 `/internal/v1/rag/query` 统一查询资产正文片段。支持 keyword、dense、hybrid。
- 文件只参与关键词召回。混搜使用 RRF 合并两个引擎的排名。显式 dense 仅召回其他资产。PostgreSQL 核实所有权、当前版本和资产筛选条件。
- 独立导入的 `/api/v1/rag/ingestions`、`/api/v1/text-ingestions` 及 `/api/v1/kb/documents/query` 已退役。

## 实现与数据边界

文件的正文分片和摘要见[共享文件解析](manticore-file-assets.md)。普通资产由 LangChain.js 切片，单片最多 800 个 Unicode 码点、重叠最多 50。Milvus 存稳定分片 ID 和索引字段，PostgreSQL 回读准确原文及范围。构建任务复核版本、所有权和租约后发布，旧点按其稳定 ID 清理。

## Zilliz Cloud 连接

使用 Zilliz Cloud 作为索引目标时，API 和 Worker 沿用 Node.js SDK `2.6.17`，通过 gRPC 连接。在私有环境文件中设置集群的 `MILVUS_ADDRESS` 和 `MILVUS_TLS=true`。通过 `MILVUS_TOKEN` 设置 Zilliz API Key，或提供该集群的 `MILVUS_USERNAME` 与 `MILVUS_PASSWORD`。

本地开发在本地环境文件给 `MILVUS_ADDRESS` 填公网地址。`test` 和今后由 `main` 发布的生产环境给同一个键填各自 VPC 的 PrivateLink 地址。如果 API 或 Worker 配有 gRPC 出口代理，将当前私网域名加入该进程的直连清单 `no_grpc_proxy`。发布后从两个 Pod 验证私网 DNS、TLS 和集合读取，再用新测试样本走通入库与检索。 [Zilliz 阿里云 PrivateLink](https://docs.zilliz.com.cn/docs/aliyun-private-link)

已发布的构建快照绑定原来的 Milvus 连接标识、数据库和集合。修改连接地址后，仍需检索的既有资产要按新配置重建并发布索引。

测试 ACK 的 RAG 非敏感参数由已有的 `huahuo-config` 提供。`MILVUS_TOKEN` 和 `RAG_EMBEDDING_API_KEY` 保存在已有的 `huahuo-api-env` Secret。API 通过 `envFrom` 读取，Worker 分别引用两个键。轮换时更新该 Secret，逐个滚动 Worker 和 API。


## 0021 集合名称切换

切换通过现有不兼容升级维护流程执行。API、Admin、Worker 和 Scheduler 采用同一版运行配置。若本地进程与测试环境共用数据库和 Milvus，一同排空相关工作。 [标准发布](standard-release.md)

1. 在当前 Milvus 数据库读回旧集合 `huahuo_kb_note_hybrid_chunks` 的 collection ID、索引与加载状态，确认新名称可用。候选配置的 `KB_CONTENT_ASSET_HYBRID_COLLECTION` 指向 `huahuo_kb_content_asset_hybrid_chunks`，并使用 `MILVUS_CREATE_IF_MISSING=false` 验收。
2. 在已审维护安排中原地更名。Node SDK 的 gRPC 调用为 `renameCollection({ collection_name: 旧名称, new_collection_name: 新名称 })`。确认 collection ID 相同，并检查运行角色对新名称的权限和读取状态。 [Zilliz 集合更名](https://docs.zilliz.com/docs/modify-collections)
3. 用候选环境运行发布的外部依赖检查，再应用 `0021_content_asset_search_terminology.sql`。迁移更新快照模式及默认集合名，原地更正 PostgreSQL 索引列名，沿用构建、任务和点 ID。
4. 用候选环境通过数据库和运行角色验收，再切换四角色。比对已发布点及抽样查询。若切换在数据库提交前中断，可按维护方案把原集合改回原名。0021 提交后，应用前进至候选版本或按独立审查的恢复方案处理。

`configHash` 按索引内容、模型和目标布局等配置计算。批大小、批次并发、超时和重试属于构建的执行参数，随快照记录。已发布或在途构建继续使用已保存的身份，资产编辑沿用当前等价索引的身份以复用未变化的点。

## 验证

pnpm test:integration --milvus 创建本项目独立临时 PostgreSQL/Redis/Manticore/Milvus，不读取业务 .env。验证解析、写入、索引发布、重复执行、失败恢复、删除、权限和普通CRUD；模型/解析/OSS使用明确替身。adapter级读回用于确认索引内容，不代表搜索产品需求或真实业务验收已确定。

脚本 rag:consistency 和 rag:verify-milvus 用于索引一致性与 schema 检查；真实目标操作仍须按具体授权执行，不因本地测试通过自行访问或修改共享集合。

## 0023 资产索引改用账号归属

资产集合的物理名称由 `snapshotForSource` 计算。原生 BM25 使用配置前缀加 `_account_v1`，`sparse-v1` 使用前缀加 `_sparse_v1_account_v1`。新集合用 `user_id` 和 PostgreSQL 当前已发布点 ID 限制召回范围。

维护时先核对旧资产构建的快照目标是否与部署配置一致，按当前索引布局准备并验证新的资产集合。0023 会让旧资产点退出服务，并把当前构建重新排队。已存在的命中可能在重建完成前暂时不可用。上线验收包括检查重建积压、真实查询和跨账号隔离；旧集合的云端清理由后续维护处理。

## 0025 资产按元数据直接召回

0025 切换时曾使用带 `_asset_v2` 后缀的集合。当前运行配置使用完整集合名。仍在使用旧集合的部署应把现有物理名称填入 `KB_CONTENT_ASSET_HYBRID_COLLECTION`，直至完成新目标的索引切换。九字段和 API 条件见[资产搜索集合](../content-assets.md#资产搜索集合)。

1. 在已授权的目标和维护窗口内预建、加载新集合，并核对运行角色访问权限。候选构建可用 `MILVUS_CREATE_IF_MISSING=true pnpm rag:verify-milvus --asset-only` 准备新集合，此命令不重建旧集合或调用模型。运行服务仍使用已审的 Milvus 配置。
2. 本次测试／开发共享库只读盘点确认没有旧资产、正文和索引构建。排空旧写入方后再次确认资产及关联仍为空，再应用 0024、0025。迁移不调度旧资产重建。
3. 检查资产索引队列是否有积压或失败，抽查账号隔离、创建和编辑时间范围、资产类型以及分片原文。用 `rag:consistency` 对账新集合。旧集合只交由单独授权的维护处理。

更新时间增量同步使用 Milvus 2.6.2 及以上版本的部分更新。 [Milvus 部分更新](https://milvus.io/docs/v2.6.x/upsert-entities.md)

## 0026 链接资产分类同步

在已审维护窗口内核对目标的 `content_assets` 表规模、待转换链接数及已发布分块数，确认迁移的表锁和更新可在配置的预算内完成。核对测试环境实际成功提交并排空旧写入和索引 Worker，再应用 `0026_asset_link_kind.sql`。迁移只转换原类型为 `creative` 且来源明确标记 `link` 的资产，保留正文、修订和时间戳。

在入口恢复前，用同一套候选配置运行能消费 `content` 队列的 Worker 和 Scheduler。用部署的迁移环境变量执行 `node dist/entrypoints/refresh-link-asset-index.js` 查看当前页。核对目标后追加 `--apply`，每次最多为 100 个已发布链接构建登记现有的元数据刷新任务。若输出包含 `nextCursor`，用 `--apply --after <nextCursor>` 继续。从首页重查可核对 `pending`、`failed`、`unscheduled` 和 `succeeded`，任务按构建去重，失败按现有任务恢复流程处理。

所有页的任务完成后，在同一目标的 API 环境执行 `node scripts/rag-consistency.mjs --asset-only`。逐页确认 `counts.missing` 和 `counts.metadata` 均为零，其中 `metadata` 的 `fields` 指出不一致的字段。随后验收 `assetKinds: ["link"]` 的搜索。元数据通过现有 `chunk_id` 就地更新，沿用当前集合、索引和向量。新建索引直接读取 PostgreSQL 保存的分类。 [标准发布](standard-release.md)

## RAG 索引对账与单来源恢复

查询服务使用现有的 PG 最终授权。运维命令核对 PostgreSQL 与 Milvus 的资产索引，可在当前目标的 API 环境运行以下只读命令。

```bash
pnpm rag:consistency --asset-only --pages 5
pnpm rag:consistency --asset-only --resume "$RESUME"
pnpm rag:consistency --backlog
```

每行 `rag.audit.page` 带有 `runId`、目标连接标识、数据库、集合、布局、该页计数和 `resume`。每页上限 128 个点，默认每目标 5 页，可用 `--page-size` 降低单页工作量。拿到非空 `resume` 后在相同目标继续，直到返回 `null`。退出码 0 表示本次页面读取成功，逐页检查 `counts` 才能判断是否存在异常。扫描期间两个存储仍可能变化，运行完可重新从首页核对。

| 报告 | 排查方向 |
|---|---|
| `missing` | PostgreSQL 仍有当前发布点，Milvus 两次读取均未找到 |
| `metadata` | 同一物理点的所有者、来源或布局支持的字段不同。BM25 也比对正文摘要 |
| `protected`、`recent` | 构建与重试保护，或退役记录仍在一小时宽限期内 |
| `retired`、`untracked` | 再次读取后仍在索引，PG 仅有已过宽限期的引用，或没有对应引用。用于人工排查，巡检期间不删除 |
| `changed` | 两次观察间状态变化，以后续巡检结果为准 |

显式来源使用 `content_asset` 检查当前资产发布状态、正文及构建。

```bash
pnpm rag:consistency --source-type content_asset --source-id "$SOURCE_ID" --user-id "$USER_ID" --verify-body
pnpm rag:consistency --source-type content_asset --source-id "$SOURCE_ID" --user-id "$USER_ID" --build-id "$BUILD_ID" --revision "$RAW_REVISION"
```

第二条是单来源修复预演，会读回实际点并给出 `indexState` 和缺口。确认来源、所属范围、构建和原文后，在目标 Worker 的运行环境为同一条命令加 `--apply`。应用每次最多处理 128 个点。修复使用原 canonical 正文和稳定点 ID，含向量的缺点沿用已配置的索引模型。单纯资产标量元数据偏差走部分更新。成功以独立读回为准；再次运行会跳过已恢复的点。旧修订、活动任务、缺失计划及损坏原文应先查明原因。

`--backlog` 按入库任务类型和活动状态报告最老任务年龄与已到期等待年龄。资产索引类型包含元数据刷新，共享文件解析任务同时纳入积压统计。单来源状态中的 `published` 表示 PG 发布，`indexState=verified` 表示本次读回通过。收到 SIGINT 或 SIGTERM 后停止发起后续批次，等待已发出的写入收尾。
