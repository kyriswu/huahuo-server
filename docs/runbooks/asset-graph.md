# 测试账号资产图谱

Flutter 入口在「我的 → 知识图谱」。账号里的所有可见资产都可以成为节点。后台消费环境开关开启后的增量，缺少可用来源或候选的资产可以独立出现。关系只供浏览。

## 启用

1. 按现有迁移流程应用 `0054_asset_graph.sql` 至 `0059_asset_graph_photo_body.sql`。更新 Agent，再更新 Server。Worker 使用既有私网 Agent 地址、混合检索 Milvus 和 Embedding 配置。纲要集合为 `asset_outlines`，文件候选复用现有正文集合。
2. 在环境的 API 和 Worker 配置 `ASSET_GRAPH_ENABLED=true` 后一起滚动，所有账号都可使用图谱，各账号独立鉴权。默认值 `false`。生成 Worker 需启用已有的 `generation` 队列。发布带图谱入口的 Flutter 客户端。
3. 在启用了 `features.contentAssetIndexing` 的测试环境保存文件，等待解析正文和正文索引就绪。再采用一份讨论同一具体问题的笔记纲要。在图谱里点该笔记查看一跳关联。模型可以返回零个匹配。

迁移 `0056` 保留旧图谱关系和滚动交接期间的旧版读写。采用新纲要时进入 `asset_outlines`，旧纲要按后续采用动作自然更新。

图谱计算启用时，发布流程用候选 Worker 的连接配置只读确认 `asset_outlines` 存在且元数据可访问。缺失时先在目标 Milvus 数据库初始化该集合，再继续发布。访问失败时核对 Worker 的连接和权限。

## 两种来源

- PDF、DOCX、XLSX、PPTX、Markdown 和 TXT 在首页导入时只提取正文。成功保存的解析正文用于登记增量。主动找关联时从正文前 50,000 个 UTF-16 单元内取样提词。作为候选时，可命中当前已发布正文索引中的任意切片。开启图谱的环境中，这六类文件可按现有正文存储上限建立完整切片索引。
- 首页导入的纯图片沿用图片解读。保存解读正文后登记图谱关联，召回使用已发布的正文切片。
- 其他资产采用智能纲要后，从所采用的纲要提词，将纲要内容切片后写入 `asset_outlines`。集合只保留向量和回查用的账号、资产、纲要版本及切片位置。纲要原文保存在 PostgreSQL。
- 模型最多提取 8 个原文短语，供本次召回和判断使用。短语暂存在任务的重试记录中，任务结束后清除。两路召回复用同一查询向量，各自按资产合并。命中后回查 PostgreSQL 的对应切片，缺少原文或版本已变化的候选直接跳过。一次判断最多比较 8 个候选，最多选 5 个。新计算替换本资产主动选的关系，其他资产主动建立的关系继续展示。

## 资源与停用

单账号一次处理一份资产，全局至多两个任务。长文件首次索引的 Embedding 用量随正文切片数增长。浏览只读 PostgreSQL，首屏至多 100 点、200 边，焦点每页至多 20 个邻居。

待办持久化在 PostgreSQL。Worker 通过并发和租约控制速度，模型用量记录在 `asset_graph.model_usage`。Agent 暂时不可用或限流时，待办记录下次尝试时间，退避最多 2 分钟。Worker 中断后可在租约到期时接续。短期访问令牌到期后，已登记待办沿用原会话校验。处理和发布时继续校验会话、账号、资产及来源版本。

`ASSET_GRAPH_COMPUTE=false` 暂停计算，账号仍能读图谱并登记新变化。`ASSET_GRAPH_ENABLED=false` 可全局关闭入口与新增登记。恢复消费时按当前授权和来源版本复核。启用流程没有旧资产扫描、备份或补算步骤。

## 接口

`GET /api/v1/asset-graph` 返回当前账号的概览。传 `focusAssetId` 读取一跳，传上页的 `cursor` 延续同一窗口。返回节点含 `assetId`、`title`、`kind`、`createdAt`，边含 `sourceId`、`targetId`。响应提供 `snapshotVersion`、`nextCursor`、`hasMore`、`nodesTruncated` 与 `edgesTruncated`。快照变化返回 409，客户端刷新窗口。资产详情和文件预览沿用现有按 ID 打开、鉴权的路径。
