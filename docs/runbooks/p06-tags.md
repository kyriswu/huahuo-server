# P06 标签化补充修订

后台提供器配置、自动提取任务及提取与应用建议接口均已移除。用户仍可维护资产标签，标签筛选和图谱继续使用已有标签。

有效标签来自 `content_asset_tags`。「我的标签」由 App 在本机记录最近用过的标签。资产图谱按当前标签关系计算。`content_asset_relations` 维护资产间的显式关系。

## HTTP 接口

`GET /api/v1/asset-tags` 分页读取当前登录账号的完整标签词表，包括已从所有资产移除但仍保存在账号下的标签。同一标签只返回一次。账号由登录凭据确定。首次请求省略查询参数，后续将上页的 `data.nextCursor` 作为 `cursor` 参数进行 URL 编码后传回。每页最多 20 条，按 `normalizedName` 升序排列。`data.items` 每项含 `tagId`、`displayName`、`normalizedName`。末页的 `nextCursor` 为 `null`，空账号返回空数组。翻页期间新增到游标之前的标签可通过刷新首页读取。

资产列表使用 `GET /api/v1/content-assets`固定每页 20 条，下一页原样传回`nextCursor`，返回null时结束。列表仅返回元信息与最多200字的纯文本`preview`，正文及资源引用通过独立资产详情读取；`preview`可能为空。更新时间降序、ID升序；翻页期间编辑或新增的资产通过刷新首屏读取，无跨请求快照。详情和part接口保持完整正文，见[分页验收](../acceptance/note-pagination.md)。此列表页大小不改变下方图谱预算。

2026-11-24 后端验证：使用临时独立 PostgreSQL 17.9 和 Redis 7.4.8 运行账号词表的 HTTP 集成用例，覆盖未登录、拒绝指定用户、空词表、两个账号使用相同标签名以及 21 条标签跨页读取。因本机 Docker 挂载脚本执行受限，验证时将同一初始化脚本复制进临时容器。CodeGraph CLI 与同级 App 源码在本次工作区不可用，已直接核对 Server 注册入口、会话校验与查询。

基础路径 `/api/v1/content-assets/:contentAssetId`，Bearer 对应的登录账号只能访问自己的资产。所有写请求带 `Idempotency-Key` 或兼容的 `X-Idempotency-Key`；标签改写额外带最新 `If-Match: <tagEtag>`，不可用 contentAssetEtag 替代。

| 方法/相对路径 | 输入 | 语义 |
|---|---|---|
| GET `/tags` | 无 | 当前集合、tagEtag/version、人工状态、内容处理状态 |
| POST `/tags` | `{name}` | 此篇增加一个标签，字面去重 |
| PUT `/tags` | `{tags:[{name}]}` | 此篇替换集合，空数组表示全部移除 |
| PATCH `/tags/:tagId` | `{name}` | 只改此篇；其他文章和旧全局标签不变 |
| DELETE `/tags/:tagId` | `{}` | 只解除映射 |

标签 1–24 Unicode 字符；NFKC/trim/小写去重，不做语义合并。人工最多 20 个（与 App 源码一致）。412 表示标签版本冲突，重读后由用户选择；幂等键重放返回原结果，同键不同请求 409。

图谱：`GET /api/v1/content-navigation/:map`，map=`overview|graph|tags` 是同一投影。可选 `tagId|contentAssetId|cursor|maxNodes|maxEdges`，默认/最大 100 节点、200 边，每页最多 50 篇资产。无标签资产也返回，共享标签边提供 `evidence`。`totalContentAssets` 为当前授权查询的全量活跃资产数，主题 `count` 为当前账号的活跃资产数（非 revision 数）；`hasMore/nextCursor/truncated/edgesTruncated` 明确局部截断。只计算当前页资产之间的边，不生成全库两两关系。

标签写入后的新读取直接使用 PostgreSQL 一致性快照，HTTP 返回 `Cache-Control: no-store`。旧游标遇到 `contentCursor` 变化返回 `409 GRAPH_CURSOR_STALE`，客户端从首页重新获取。 [App 实际参照](../app-reference.md)

当前工作区搜索可用 `keyword`、`hybrid`，支持标签、来源、时间和文件夹筛选。最多返回 30 条结果，结果携带资产身份和原文所在部分。 [知识库手册](milvus.md)

## 原文件

标签接口保留空的 `suggestions` 和 `extraction` 响应字段供旧版客户端解析。历史配置中的 `features.tagProvider` 会被忽略。已有标签和历史任务记录保留。

原文件先完成通用上传。在需要整理为资产的业务里，可调用 `POST /content-assets` 传入空 `parts.raw` 并引用 `resourceId`。此时资产的 `contentStatus` 为 `draft`，可手动编辑标签。`POST /content-asset-imports` 用于可编辑的纯文本和 Markdown。标签接口继续通过 `processingStatus` 返回 `ready` 或 `needs-processing`，后者表示内容尚未就绪。[资源上传](user-storage-layout.md) · [资产内容状态](../content-assets.md#资产内容状态)

## 历史验收 · P06 初次验收

`node scripts/verify.mjs`：Node24 Docker typecheck/lint/build、18 unit、9 contract、67 real PG/Redis integration。100k 高频单标签测试在随机独立数据库，空正文元数据批量 fixture，2 页与 2 个聚焦查询加 EXPLAIN 合计 427ms；单页节点<=12/边<=8，全量计数 100000，移除后99999，游标失效。执行计划使用 notes_graph_page 和 content_asset_tags_topic_members 索引；环境：本机 Colima aarch64，Docker VM 2 CPU / 2,054,778,880 bytes RAM，PostgreSQL 17.9、Redis 7.4.8、Node24 工具容器。这是本机容量样例，不代表生产全文/并发负载或任何 100k 内容都能固定延迟。其余测试涵盖 A/B/C、多共同标签、篇内重命名、人工/正文/删除/文件夹在提取中变化、重复完成、失效租约、provider 失败/非法结果、跨用户/同用户不同工作区、原文件下载保留、真实 HTTP 序列化。

构建 `huahuo-server:p06-tags`，同一 Compose 迁移 0008（保留 0001–0007、正文和数据卷），api-server/worker/admin/scheduler 独立运行，schema 8。下一阶段 P07；持续约束见 specs/backend-plan/13_知识图谱标签化补充要求.md。
