# 历史切换 · Milvus 无正文检索

独立文档的 Milvus 关键词集合已退役。当前文件与普通资产的存储和查询路径见[索引手册](milvus.md)。

资产集合存稠密和稀疏向量。`KB_INDEX_LAYOUT=sparse-v1` 将文件和独立文本的关键词检索切到以 `_sparse_v1` 结尾的文档集合。文档集合存稀疏向量、稳定点 ID、用户、工作区、来源和索引状态。正文及文件规范正文的对象 URI 以 PostgreSQL 为准。 [资产术语与正文来源](../content-assets.md)

## 召回与回查

| 模式 | 召回路径 |
| --- | --- |
| `keyword` | 沿用 Milvus 的 Jieba、English 和 ICU 分词。语言路由进入稀疏向量坐标，一次内积召回。 |
| `dense` | 沿用 1024 维 FP16 向量和余弦距离。 |
| `hybrid` | 对通过 PostgreSQL 复核的稠密和稀疏召回结果做全局 RRF 融合。 |

0022 在 PostgreSQL 维护只追加的哈希词项字典，保证已有坐标在编辑、重试和换进程后稳定。词频权重使用固定参考长度，查询词使用等权。排序分数会和原生 BM25 不同。分词调用 Milvus 的分析器，正文只作为分析请求输入。索引写入只带向量和筛选字段。Server 进程内缓存有界的查询编码，未分配的坐标可在后续查询时重新读取。 [Milvus 稀疏向量](https://milvus.io/docs/v2.6.x/sparse_vector.md) · [旧版 BM25 输入要求](https://docs.zilliz.com/docs/full-text-search)

文档查询先通过 PostgreSQL 验证会话并获取该账号启用的工作区。Milvus 按用户、工作区、来源类型 `file` / `text` 及可选文档 ID 检索。Server 只用召回的点 ID 批量核对来源可见性、当前修订、已发布构建以及配置的集合和布局。旧点占据排名时可以扩大召回，每路最多取 1,000 个候选。此流程适用于原生 BM25 和稀疏向量两种文档布局。 [候选校验](../../src/modules/kb/read.ts) · [文档回归用例](../../tests/integration/knowledge-base.test.ts)

Server 批量取入选构建的正文或对象 URI，按范围和哈希校验片段，并在返回前再次核对权限与修订。同一来源的正文在请求内只读一次。资产可选外部重排默认关闭，开启后只发送已授权且在重排预算内的片段。 [查询实现](../../src/modules/rag/query-service.ts) · [批量回查用例](../../tests/unit/rag-global-recall.test.ts)

## 编辑与清理

资产保留分块正文哈希、向量化输入哈希和重复块出现次数。新代集合独立记录构建状态，相同输入可沿用旧版点 ID。同一集合内只向量化和写入变化的分块。新构建发布后，清理旧版独有点，按构建存储的真实集合执行。隔离验收验证编辑一个章节只向量化一块，删掉一个章节时向量化零块，旧点从对应集合消失。 [索引执行](../../src/modules/kb/jobs.ts)

## 测试环境维护切换

1. 等受保护 `main` 的 Compose 透传由 owner 合入，以及业务 `test` 合入提交的 Server CI 通过。确认测试成功基准仍是 `3f751ac`。准备同一份候选配置 `KB_INDEX_LAYOUT=sparse-v1` 和 `RAG_RERANK_PROVIDER=disabled`。普通自动发布继续按清单停在不兼容门禁。
2. 用现有维护锁排空旧角色和索引任务。重新核对集合名称与 ID、PostgreSQL 已发布构建和未完成索引任务，以及开发和测试共用库的实际状态。首轮只读预检显示 0021，两套旧集合、已发布构建和待索引任务均为零，测试 Milvus 可运行 Jieba。若出现活跃旧构建，先完成按修订重建和对账。若旧集合点数变化，先核对其归属与发布状态。
3. 通过候选现有索引创建入口初始化两套新集合，验收字段白名单、向量类型与度量。以已审清单执行 0022 与各角色数据库验收，按既有门禁切换角色和恢复写入。
4. 在测试新目标用可回收夹具验证 `keyword` 和 `hybrid`。复查旧集合仍无运行配置、待处理任务或已发布构建依赖，再对照维护前记录的两个集合 ID 退役旧集合。此步骤也需走已审维护入口。 [标准维护发布](standard-release.md) · [发布验收脚本](../../scripts/release/changes/20261119-milvus-textless/)

## 验收方法

`pnpm test:integration --milvus --rag-acceptance` 使用隔离的 PostgreSQL、Redis、Milvus 2.6.26 和合成 Embedding。用同一套标注语料比较 BM25 与无正文文档布局，并测量双实例混合负载的有效吞吐、P95、P99 和拒绝率。真实云对象读取、付费模型延时及共享环境容量需单独测量。复跑条件见 [RAG 上线前隔离验收](../acceptance/rag-release-baseline.md)。
