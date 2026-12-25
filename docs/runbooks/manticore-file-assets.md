# 共享文件解析与检索

## 业务流程

- PDF、DOCX、XLSX、PPTX、TXT、MD、CSV、HTML、HTM 由同一[格式数组](../../src/modules/content-assets/file-formats.ts)选择文档解析流程。原件保存在对象存储。轻量文本及符合条件的 PDF 由 Worker 就地解析，其余文件使用已有异步解析节点。
- 同一账号、资源 ID 和对象版本对应 PostgreSQL 中唯一的 `file_documents` 记录以及一个 `file-document.parse` 任务。文件资产导入和聊天附件准备都登记该记录。已就绪的解析直接复用；新文件返回处理中，解析与写入完成后发布。资产原件替换或单独编辑产生新的不可变文档版本。
- PostgreSQL 的文件元数据保存内容哈希、字数、分片数、页数以及一个 Markdown 概览字段，其中包含整体摘要和章节标题、摘要、原文起止位置。摘要沿用 Markdown 结构并提取章节开头、中间和结尾的代表性句子。资产正文和聊天附件仅存文档引用，解析回调中的正文在结果确认后释放。
- Manticore 保存每个文档的正文分片，按章节范围使用同一 LangChain.js 递归切片器，每片最多 2,000 个 Unicode 码点，最多重叠 50 个码点。分片包含 UTF-16 原文范围 `[startOffset,endOffset)`，及用于无重复恢复全文的核心范围。所有文档均通过连续分片的核心范围恢复全文，重叠区只读取一次。完整正文读取后核对原文长度和 SHA-256。关键词查询支持同一分片内任意位置的多词组合。
- 解析结果先写入 Manticore 并核对写入回执，再更新 PostgreSQL 中的发布状态。任务失败可沿用原有任务重试机制。源文件和资产、消息引用都解除后，Worker 清理无引用文档及分片。

## Agent 读取接口

Agent 使用可信用户身份访问 `POST /internal/v1/chat/attachments/prepare` 和 `/refs`，沿用附件就绪轮询及消息引用校验。资产引用和聊天附件共享下面的读取契约。

| 内部入口 | 授权范围 |
| --- | --- |
| `POST /internal/v1/chat/attachments/read` | 用户、会话、消息及资源引用 |
| `POST /internal/v1/content-assets/read` | 用户的有效资产 |

默认取得概要。响应包含 `documentId`、`documentVersion`（正文 SHA-256）、`sourceLength`、`chunkCount`、`totalChars`、`offsetUnit=utf16`。后续读取提交同一版本，资产版本发生变化时返回 409。

| mode | 参数与返回内容 |
| --- | --- |
| `summary` | 整体概览、章节摘要及 UTF-16 原文范围 |
| `full` | 短文完整内容。长文每次最多 20,000 UTF-16 单元，提交 `nextOffset` 继续 |
| `range` | `startOffset` 和 `endOffset`，超出单页的范围可续读。返回实际起止和下一位置 |
| `search` | `query` 和可选 `limit`（默认 10，最多 50），返回正文命中、分片 ID、起止范围和相关度 |

Agent `readChatMaterials` 逐次选择摘要、范围、全文或关键词，正文只在本轮模型输入中传递。历史消息保存材料标识及工具回执。引用前一条消息或关联资产时复用发布版本。音视频文字和其它资产保留既有读取契约。

## 资产搜索

文件资产的关键词查找走 Manticore，使用中文单字索引及短语匹配。授权条件由 PostgreSQL 核实账号、资产当前正文引用、有效状态和筛选范围。直接从首页的 `GET /api/v1/content-assets?keyword=...` 可查文件全文的关键词，保留标题、标签、文件名匹配及既有分页顺序。列表预览从摘要生成，详情和原文分栏可按现有响应契约读取正文。

`POST /api/v1/content-assets/search` 按资产返回，`POST /api/v1/kb/content-assets/query` 和资产来源的 `/api/v1/rag/query` 返回正文片段。只查文件时使用 `keyword`，显式 `dense` 仅查非文件资产。其它资产继续使用 Milvus `hybrid` 索引，文件与其它资产混搜时各引擎的排名用 RRF 合并。独立资料导入及其查询接口已退役，文件统一经资产和聊天附件入口关联共享文档。

## 测试环境接入

1. 确认[独立 Manticore 服务](../../deploy/k8s/manticore/README.md)就绪。维护身份执行 [file-documents-v1.sql](../../infra/manticore/file-documents-v1.sql) 分片表的 DDL，验证表结构和分词配置。引擎和业务发布各自维护。
2. 为 API 和 Worker 创建分别独立的业务账户，授予分片表的读写权限。API 需要读文件以及保存用户单独编辑的文件版本，Worker 负责解析、写入和清理。

   ```sql
   GRANT read ON 'huahuo_file_document_chunks_v1' TO 'file_api';
   GRANT write ON 'huahuo_file_document_chunks_v1' TO 'file_api';
   ```

   Worker 账户使用同样的分片表权限。将账户创建时返回的 Bearer 令牌分别存入 `huahuo-api-env`、`huahuo-worker-env` 的 `MANTICORE_TOKEN`。两角色的 `MANTICORE_URL=http://huahuo-manticore.ns-applications.svc.cluster.local:9308`。生产环境使用其独立地址和独立业务账户。集群内网络策略开放 API、Worker 及其发布验证 Job。
3. 先发布兼容既有接口的 Agent，再完成 PostgreSQL 0065 和 API、Worker、Scheduler、Admin 的维护发布。测试用新上传文档验证，不执行历史正文迁移。文件解析要求部署可用的 Manticore 连接，缺少配置时返回服务不可用。
4. 使用合成文档验证 Agent 附件准备、同一原件保存为资产、摘要和章节范围、长文续读、关键词检索、消息引用及账号隔离。

## 本地验证

`pnpm test:integration --milvus --manticore` 创建一次性 PostgreSQL、Redis、Milvus 和 Manticore 容器。Manticore 限制 0.5 核及 1Gi 内存，验证实际中文索引、写入、完整正文、分片范围和混合召回。对象存储、外部解析节点和模型使用测试替身。Agent 的 Mastra 运行时另有摘要、搜索、范围、全文分页与重复引用的应用契约测试。

2026-12-19，共享文件首次接入时隔离 PostgreSQL/Redis 回归通过 841 项、跳过 28 项，真实 Manticore、Milvus 与 PG/Redis 的目标组合通过 23 项。迁移从 0064 升至 0065，重复执行无待应用；维护验收覆盖排空、活跃连接阻断和精确迁移版本。已回读 Apifox 的资产创建、列表、详情、编辑、正文搜索及聊天附件准备六个既有条目。请求、响应、鉴权及既有示例保留，说明与共享文件流程一致。

分片表归并后，本地单元测试 4 项通过，仅创建分片表的真实 Manticore、Milvus 与 PostgreSQL/Redis 验证组合 23 项通过。短文用例覆盖超过 64 个分片及 20,000 个 UTF-16 单元的完整恢复，长文覆盖全文续读和按范围读取。
