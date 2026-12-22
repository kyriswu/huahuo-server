# 入库、索引与现有查询实现

搜索功能确定需要，现有技术实现保留；业务范围、交互和具体细节尚未确定。本文只说明代码现状，不要求未来沿用当前API、参数、分类、排序或预算。见[需求边界](search-status.md)。

## 当前入库链路

| 来源 | 索引模式 | 现有处理 | 默认集合 |
| --- | --- | --- | --- |
| 文件资产正文，启用 [Manticore](manticore-file-assets.md) 时 | `keyword` | 共享解析任务发布文件摘要和正文分片，资产与聊天引用版本 | `huahuo_file_document_chunks_v1` |
| 其余资产正文 | `hybrid` | 保存当前 raw，按配置创建 Task/Outbox，分段、Embedding、写索引 | `huahuo_kb_content_asset_hybrid_chunks` |
| 经 `/rag/ingestions` 单独导入的 OSS 文件 | `keyword` | 外部解析器读取 OSS URL，保存规范正文、目录与图片回执，分段写入 | `huahuo_kb_keyword_chunks` |
| 独立导入文本 | `keyword` | 保存原文，按现有分段规则写入 | `huahuo_kb_keyword_chunks` |

未配置 Manticore 的环境沿用原有资产混合索引。混合检索的资产正文使用 `qwen3.7-text-embedding-flash`，原生 1024 维 FP16。资产使用应用侧稀疏向量，独立文档关键词索引仍按配置选择 BM25 或稀疏向量。标签图谱由有效标签关系形成。

## 现有查询实现（技术现状）

- `/api/v1/rag/query` 与 `/internal/v1/rag/query` 使用同一个 RagQueryService。
- `/api/v1/kb/content-assets/query` 查询已发布的资产正文，支持 `keyword`、`dense` 和 `hybrid`。
- `/api/v1/kb/documents/query` 按 `keyword` 查询文件和独立文本，结果保留 `file` 或 `text` 来源。
- `/api/v1/content-assets/search` 复用资产查询，支持 `keyword` 和 `hybrid`。受相同权限及资产筛选约束的标题命中优先返回，并按资产 ID 去重。
- 启用 Manticore 后文件资产按关键词召回，显式 `dense` 查询不包含文件。混搜时，文件关键词排名与其他资产的排名通过 RRF 合并。文件命中必须属于当前正文版本，文件分块不发往向量或重排模型。
- 混合索引资产在 Milvus 按账号和可选条件召回，独立文档按账号及可用工作区召回。PG 按命中 ID 批查可见分片。无图手工文章直接用原生 BM25 返回的摘录，编辑过程中也可读到旧分片。带图文章、文件及仅存 ID 的稀疏索引按需读取与分片偏移对应的原文。找不到来源或可用摘录时跳过。
- 分片查询只召回一轮。资产列表遇到同篇文章占满候选时最多再查一轮。索引命中旧正文时，列表可以返回在 PG 查到的当前文章，沿用客户端的 `staleSource` 字段表示索引正文是否落后。重排或图片预览后沿用选中的摘录，同时复核会话和工作区访问权。业务搜索使用 Eventually，混合查询由 API 在内存中用 RRF 合并两路排名。
- App 首页搜索使用 `GET /api/v1/content-assets?keyword=...`。标题、文件名、标签及其它资产正文按 PG 筛选，接入 Manticore 的文件正文走关键词检索。

## 实现与数据边界

- lib/document-processing/structure 独立生成正文 TOC 与临时章节范围；临时章节不是业务实体。
- lib/document-processing/source-spans 通过 LangChain.js 递归切片保留 UTF-16 原文范围。混合索引每段最多 800 码点、最多重叠 50 码点。独立导入资料每段最多 2000 码点、零重叠。混合索引分别构建稠密、稀疏输入，并在查询时核对当前规则的发布状态。
- lib/rag-indexing/index 与 lib/search-index/keyword-indexing 负责已准备记录的批次写入。
- modules/kb/profile 按业务来源固定存储目标、模型与构建快照。modules/kb/jobs、ingestion、rag/jobs、text-ingestion/jobs 负责各自授权、租约、发布和清理。
- PostgreSQL 保存正文身份、修订、构建、范围、哈希、点ID与状态；向量写 Milvus。非文件资产正文由 PostgreSQL 保存。共享文件正文由 Manticore 保存，PG 记录摘要及版本引用。原生 BM25 文档集合另存其索引文本。
- 用户/工作区归属、正文修订、租约及当前发布状态在事务边界复核。删除通过既有任务精确清理；编辑和恢复不信任已清理点的旧 ready 标记。

Embedding仍用现有百炼同步接口，单HTTP批次最多20条；输入预算用UTF-8字节数加16保守估计，不冒充供应商真实token用量。端点/模型/凭据在授权部署配置中提供，后台仅管理索引批次、并发、超时、重试及正文上限。已有可选重排仍使用 RAG_RERANK_* 技术配置；不因保留配置自动启用或调用真实模型。

## Zilliz Cloud 连接

使用 Zilliz Cloud 作为索引目标时，API 和 Worker 沿用 Node.js SDK `2.6.17`，通过 gRPC 连接。在私有环境文件中设置集群的 `MILVUS_ADDRESS` 和 `MILVUS_TLS=true`。通过 `MILVUS_TOKEN` 设置 Zilliz API Key，或提供该集群的 `MILVUS_USERNAME` 与 `MILVUS_PASSWORD`。

本地开发在本地环境文件给 `MILVUS_ADDRESS` 填公网地址。`test` 和今后由 `main` 发布的生产环境给同一个键填各自 VPC 的 PrivateLink 地址。如果 API 或 Worker 配有 gRPC 出口代理，将当前私网域名加入该进程的直连清单 `no_grpc_proxy`。发布后从两个 Pod 验证私网 DNS、TLS 和集合读取，再用新测试样本走通入库与检索。 [Zilliz 阿里云 PrivateLink](https://docs.zilliz.com.cn/docs/aliyun-private-link)

已发布的构建快照绑定原来的 Milvus 连接标识、数据库和集合。修改连接地址后，仍需检索的既有资料要按新配置重建并发布索引。

测试 ACK 的 RAG 非敏感参数由已有的 `huahuo-config` 提供。`MILVUS_TOKEN` 和 `RAG_EMBEDDING_API_KEY` 保存在已有的 `huahuo-api-env` Secret。API 通过 `envFrom` 读取，Worker 分别引用两个键。轮换时更新该 Secret，逐个滚动 Worker 和 API。


## 0021 集合名称切换

切换通过现有不兼容升级维护流程执行。API、Admin、Worker 和 Scheduler 采用同一版运行配置。若本地进程与测试环境共用数据库和 Milvus，一同排空相关工作。 [标准发布](standard-release.md)

1. 在当前 Milvus 数据库读回旧集合 `huahuo_kb_note_hybrid_chunks` 的 collection ID、索引与加载状态，确认新名称可用。候选配置的 `KB_CONTENT_ASSET_HYBRID_COLLECTION` 指向 `huahuo_kb_content_asset_hybrid_chunks`，并使用 `MILVUS_CREATE_IF_MISSING=false` 验收。
2. 在已审维护安排中原地更名。Node SDK 的 gRPC 调用为 `renameCollection({ collection_name: 旧名称, new_collection_name: 新名称 })`。确认 collection ID 相同，并检查运行角色对新名称的权限和读取状态。 [Zilliz 集合更名](https://docs.zilliz.com/docs/modify-collections)
3. 用候选环境运行发布的外部依赖检查，再应用 `0021_content_asset_search_terminology.sql`。迁移更新快照模式及默认集合名，原地更正 PostgreSQL 索引列名，沿用构建、任务和点 ID。
4. 用候选环境通过数据库和运行角色验收，再切换四角色。比对已发布点及抽样查询。若切换在数据库提交前中断，可按维护方案把原集合改回原名。0021 提交后，应用前进至候选版本或按独立审查的恢复方案处理。

`configHash` 按索引内容、模型和目标布局等配置计算。批大小、批次并发、超时和重试属于构建的执行参数，随快照记录。已发布或在途构建继续使用已保存的身份，资产编辑沿用当前等价索引的身份以复用未变化的点。

## 验证

pnpm test:integration --milvus 创建本项目独立临时 PostgreSQL/Redis/Milvus，不读取业务 .env。验证解析、写入、索引发布、重复执行、失败恢复、删除、权限和普通CRUD；模型/解析/OSS使用明确替身。adapter级读回用于确认索引内容，不代表搜索产品需求或真实业务验收已确定。

脚本 rag:consistency 和 rag:verify-milvus 用于索引一致性与 schema 检查；真实目标操作仍须按具体授权执行，不因本地测试通过自行访问或修改共享集合。

## 0023 资产索引改用账号归属

资产集合的物理名称由 `snapshotForSource` 计算。原生 BM25 使用配置前缀加 `_account_v1`，`sparse-v1` 使用前缀加 `_sparse_v1_account_v1`。新集合用 `user_id` 和 PostgreSQL 当前已发布点 ID 限制召回范围。独立文档集合沿用现有方案。

维护时先核对旧资产构建的快照目标是否与部署配置一致，按当前索引布局准备并验证新的资产集合。0023 会让旧资产点退出服务，并把当前构建重新排队。已存在的命中可能在重建完成前暂时不可用。上线验收包括检查重建积压、真实查询和跨账号隔离；旧集合的云端清理由后续维护处理。

## 0025 资产按元数据直接召回

0025 切换时曾使用带 `_asset_v2` 后缀的集合。当前运行配置使用完整集合名。仍在使用旧集合的部署应把现有物理名称填入 `KB_CONTENT_ASSET_HYBRID_COLLECTION`，直至完成新目标的索引切换。九字段和 API 条件见[资产搜索集合](../content-assets.md#资产搜索集合)。独立文档的集合布局由已有配置决定。

1. 在已授权的目标和维护窗口内预建、加载新集合，并核对运行角色访问权限。候选构建可用 `MILVUS_CREATE_IF_MISSING=true pnpm rag:verify-milvus --asset-only` 准备新集合，此命令不重建旧集合或调用模型。运行服务仍使用已审的 Milvus 配置。
2. 本次测试／开发共享库只读盘点确认没有旧资产、正文和索引构建。排空旧写入方后再次确认资产及关联仍为空，再应用 0024、0025。迁移不调度旧资产重建。
3. 检查资产索引队列是否有积压或失败，抽查账号隔离、创建和编辑时间范围、资产类型以及分片原文。用 `rag:consistency` 对账新集合。旧集合只交由单独授权的维护处理。

更新时间增量同步使用 Milvus 2.6.2 及以上版本的部分更新。 [Milvus 部分更新](https://milvus.io/docs/v2.6.x/upsert-entities.md)

## 0026 链接资产分类同步

在已审维护窗口内核对目标的 `content_assets` 表规模、待转换链接数及已发布分块数，确认迁移的表锁和更新可在配置的预算内完成。核对测试环境实际成功提交并排空旧写入和索引 Worker，再应用 `0026_asset_link_kind.sql`。迁移只转换原类型为 `creative` 且来源明确标记 `link` 的资产，保留正文、修订和时间戳。

在入口恢复前，用同一套候选配置运行能消费 `content` 队列的 Worker 和 Scheduler。用部署的迁移环境变量执行 `node dist/entrypoints/refresh-link-asset-index.js` 查看当前页。核对目标后追加 `--apply`，每次最多为 100 个已发布链接构建登记现有的元数据刷新任务。若输出包含 `nextCursor`，用 `--apply --after <nextCursor>` 继续。从首页重查可核对 `pending`、`failed`、`unscheduled` 和 `succeeded`，任务按构建去重，失败按现有任务恢复流程处理。

所有页的任务完成后，在同一目标的 API 环境执行 `node scripts/rag-consistency.mjs --asset-only`。逐页确认 `counts.missing` 和 `counts.metadata` 均为零，其中 `metadata` 的 `fields` 指出不一致的字段。随后验收 `assetKinds: ["link"]` 的搜索。元数据通过现有 `chunk_id` 就地更新，沿用当前集合、索引和向量。新建索引直接读取 PostgreSQL 保存的分类。 [标准发布](standard-release.md)

## RAG 索引对账与单来源恢复

查询服务使用现有的 PG 最终授权。运维命令单独核对两个存储，可在当前目标的 API 环境运行以下只读命令。

```bash
pnpm rag:consistency --asset-only --pages 5
pnpm rag:consistency --documents-only --pages 5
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

显式来源可以检查 PG 进度和保存的正文。资产使用 `content_asset`，文件使用 `file`，独立文本使用 `text`。文件和文本需提供 `--workspace-id`。

```bash
pnpm rag:consistency --source-type content_asset --source-id "$SOURCE_ID" --user-id "$USER_ID" --verify-body
pnpm rag:consistency --source-type content_asset --source-id "$SOURCE_ID" --user-id "$USER_ID" --build-id "$BUILD_ID" --revision "$RAW_REVISION"
```

第二条是单来源修复预演，会读回实际点并给出 `indexState` 和缺口。确认来源、所属范围、构建和原文后，在目标 Worker 的运行环境为同一条命令加 `--apply`。应用每次最多处理 128 个点。修复使用原 canonical 正文和稳定点 ID，含向量的缺点沿用已配置的索引模型。单纯资产标量元数据偏差走部分更新。成功以独立读回为准；再次运行会跳过已恢复的点。旧修订、活动任务、缺失计划及损坏原文应先查明原因。

`--backlog` 按入库任务类型和活动状态报告最老任务年龄与已到期等待年龄。资产索引类型包含元数据刷新，文件和文本类型包含解析。单来源状态中的 `published` 表示 PG 发布，`indexState=verified` 表示本次读回通过。收到 SIGINT 或 SIGTERM 后停止发起后续批次，等待已发出的写入收尾。
