# 测试账号资产图谱

Flutter 入口在「我的 → 知识图谱」。账号里的所有可见资产都可以成为节点。后台消费环境开关开启后的增量，缺少可用来源或候选的资产可以独立出现。关系只供浏览。

## 启用

1. 按现有迁移流程应用 `0054_asset_graph.sql` 和 `0055_asset_graph_document_candidates.sql`。更新 Agent，再更新 Server。Worker 使用既有私网 Agent 地址、混合检索 Milvus 和 Embedding 配置。图谱纲要集合使用资产集合名加 `_graph_v1`。文件候选复用现有正文集合。
2. 在环境的 API 和 Worker 配置 `ASSET_GRAPH_ENABLED=true` 后一起滚动，所有账号都可使用图谱，各账号独立鉴权。默认值 `false`。生成 Worker 需启用已有的 `generation` 队列。发布带图谱入口的 Flutter 客户端。
3. 在启用了 `features.contentAssetIndexing` 的测试环境保存文件，等待解析正文和正文索引就绪。再采用一份讨论同一具体问题的笔记纲要。在图谱里点该笔记查看一跳关联。模型可以返回零个匹配。

## 两种来源

- PDF、DOCX、XLSX、PPTX 共用一份格式名单。成功保存的解析正文用于登记增量。主动找关联时从正文前 50,000 个 UTF-16 单元内取样提词。作为候选时，可命中当前已发布正文索引中的任意切片。开启图谱的环境中，这四类文件可按现有正文存储上限建立完整切片索引。
- 其他资产采用智能纲要后，从采用版本的纲要取样提词。5 万字的文件窗口只用于文件主动取样。
- 模型最多提取 8 个原文短语。两路召回复用同一查询向量，文件切片按资产合并。一次判断最多比较 8 个候选，最多选 5 个。普通候选使用纲要短语，文件候选使用一小段命中的正文。两路共用现有生成预算。

## 资源与停用

单账号一次处理一份资产，全局至多两个任务。长文件首次索引的 Embedding 用量随正文切片数增长。浏览只读 PostgreSQL，首屏至多 100 点、200 边，焦点每页至多 20 个邻居。

默认 UTC 日额度为每账号 120,000 Token、全局 2,000,000 Token，可用 `ASSET_GRAPH_USER_DAILY_TOKENS` 与 `ASSET_GRAPH_DAILY_TOKENS` 调整。每次生成先预留该阶段上限，有用量回执时退还差额。向量服务与文档解析各自计费。使用 `asset_graph.model_usage` 查看模型回执。阶段失败保留已发布关系，临时故障有限重试。超过额度的待办推迟到下一 UTC 日；会话失效的任务结束。

`ASSET_GRAPH_COMPUTE=false` 暂停计算，账号仍能读图谱并登记新变化。`ASSET_GRAPH_ENABLED=false` 可全局关闭入口与新增登记。恢复消费时按当前授权和来源版本复核。启用流程没有旧资产扫描、备份或补算步骤。

## 接口

`GET /api/v1/asset-graph` 返回当前账号的概览。传 `focusAssetId` 读取一跳，传上页的 `cursor` 延续同一窗口。返回节点含 `assetId`、`title`、`kind`、`createdAt`，边含 `sourceId`、`targetId`。响应提供 `snapshotVersion`、`nextCursor`、`hasMore`、`nodesTruncated` 与 `edgesTruncated`。快照变化返回 409，客户端刷新窗口。资产详情和文件预览沿用现有按 ID 打开、鉴权的路径。
