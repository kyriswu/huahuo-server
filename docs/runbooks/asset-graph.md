# 测试账号资产图谱

Flutter 入口在「我的 → 知识图谱」。可见的真实资产都可以成为节点。后台只消费账号启用后产生的增量。旧资料照常可见，后续发生合格的采用操作时才获得图谱短语。关系只供浏览。

## 启用

1. 按现有迁移流程应用 `0054_asset_graph.sql`，发布带 `POST /internal/v1/asset-graph` 的 Agent。Worker 需要已有的私网 Agent 地址、混合检索 Milvus 和 Embedding 配置。图谱集合使用资产集合名加 `_graph_v1`。模型、Redis 和 PostgreSQL 沿用项目配置。
2. 在 API 和处理资产的 Worker 上把 `ASSET_GRAPH_ACCOUNTS` 设置为同一测试账号 UUID。多账号使用逗号分隔，空值关闭。生成 Worker 需启用已有的 `generation` 队列。发布带图谱入口的 Flutter 客户端。
3. 保存自由创作并采用纲要，再给讨论同一具体问题的音频采用纲要。打开图谱，点资产查看一跳关联或打开原件。模型可以返回零个匹配。PDF、DOCX、XLSX、PPTX 从解析正文成功提交处分流，之后手动采用纲要只更新纲要。

## 资源与停用

单账号一次处理一份资产，全局至多两个任务。每份输入从已保存的前 50,000 个 UTF-16 单元中取有限片段，最多提取八个原文短语。最多八个候选进入判断，最多选五个。浏览只读 PostgreSQL，首屏至多 100 点、200 边，焦点每页至多 20 个邻居。

默认 UTC 日额度为每账号 120,000 Token、全局 2,000,000 Token，可用 `ASSET_GRAPH_USER_DAILY_TOKENS` 与 `ASSET_GRAPH_DAILY_TOKENS` 调整。每次生成先预留该阶段上限，有用量回执时退还差额。向量服务与文档解析各自计费。使用 `asset_graph.model_usage` 查看模型回执。阶段失败保留已发布关系，临时故障有限重试。超过额度的待办推迟到下一 UTC 日；会话失效的任务结束。

`ASSET_GRAPH_COMPUTE=false` 暂停计算，已启用账号仍能读图谱并登记新变化。从名单移除账号可同时关闭入口与新增登记。恢复消费时按当前授权和来源版本复核。启用流程没有旧资产扫描、备份或补算步骤。

## 接口

`GET /api/v1/asset-graph` 返回当前账号的概览。传 `focusAssetId` 读取一跳，传上页的 `cursor` 延续同一窗口。返回节点含 `assetId`、`title`、`kind`、`createdAt`，边含 `sourceId`、`targetId`。响应提供 `snapshotVersion`、`nextCursor`、`hasMore`、`nodesTruncated` 与 `edgesTruncated`。快照变化返回 409，客户端刷新窗口。资产详情和文件预览沿用现有按 ID 打开、鉴权的路径。
