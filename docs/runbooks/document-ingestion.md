# 资产正文入库

内容资产的当前原文保存在 `content_asset_parts`。保存或修改 `parts.raw` 时，如果已启用 `features.contentAssetIndexing`，业务事务固定原文修订和授权归属，并创建 `kb_content_asset_hybrid_builds`、Task 与 Outbox。仅改标题、纲要或其他原文之外的字段时复用当前原文索引。

音频转写回调和 Worker 轮询补取结果共用同一写回逻辑。启用资产正文索引后，成功写入的非空转写全文和单段校对后的全文均按新正文版本调度索引，沿用 `rag.plainTextMaxChars` 限制。失败、重复或已被新版本取代的回执不会创建新构建。转写成功后可通过 `GET /api/v1/content-assets/{contentAssetId}/ingestions` 比较 `sourceRevision` 和详情的 `rawPartRevisionId`，核对当前版本的索引状态。

Worker 使用 LangChain.js 递归切片，按章节、表格和图片归属保留原文边界，普通资产上限为 800 Unicode 码点，同范围最多重叠 50 码点。Embedding 使用 `qwen3.7-text-embedding-flash`，输入预算按 UTF-8 字节数加 16 保守估计。`kb_content_asset_hybrid_chunks` 保存范围、哈希和点 ID。只召回当前切片规则的已发布构建，编辑后复用未变点，在构建保存的目标中清理失效点。 [模块化文档处理](modular-document-processing.md)

请求以 `/api/v1/content-assets/{contentAssetId}` 为基础路径。

| 方法及路径 | 结果 |
| --- | --- |
| `GET` 基础路径 | 资产详情。可用 `revisionId` 验证整篇资产的当前修订，版本不符返回 409。 |
| `GET /parts/{part}` | 当前部分的正文和 `partRevisionId`。 |
| `PATCH` 基础路径 | 携带 `If-Match` 和 `X-Idempotency-Key`，用 `parts.raw`、`parts.outline` 单独或一起保存正文和纲要。 |
| `GET /ingestions` | 当前账号的资产构建任务概况。 |

资产搜索返回 `part=raw` 和整篇资产的 `revisionId`。RAG 详细结果还返回原文修订、命中范围和正文。索引依照资产的归属账号与当前原文版本查找。 [资产与入口](../content-assets.md) · [索引配置与维护](milvus.md)
