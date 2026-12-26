# P11 外部世界公共检索验收

**P6 更新**　以下为 P0–P2 历史记录。当前标准入口已支持按配置启用双向 TLS 验证器，跨进程接入请使用 [P6 配置与验证步骤](external-world-p6.md)。

基于 Server `819ae792`、[公共检索方案](../external-world-retrieval-plan.md)。本期止于 P2，尚不包含 Jev 和多跳。

## P0 契约和固定语料

使用 `splitMaterial`、`buildChunks` 和现有共享切片逻辑生成 6 篇虚构作品，保留作品头、原文块、分块、坐标与摘要。标注预期为“网球 发球机”命中 1、2、4，限定抖音与 [1200,1500) 后只返回 1。时间均为合成毫秒值。大写全角型号、跨块原文、转写、撤回与换代单独验证。

`pnpm exec vitest run tests/unit/world-search-policy.test.ts` 通过 3 项。只验证输入、范围、分词与样本，不代表真实搜索效果。

## P1 真实引擎召回

用 Node 26.11.0、pnpm 10.15.1、Manticore 32.1.3 验证。生产分词把“发球机”拆成“发 球 机”。初次在混合语料中排序为 4、2、1。改用 `idf=plain` 后在仅有六篇的测试中仍为 2、1、4。随后独立对照六篇与额外加入 40 篇同标题长文本的两组数据，固定标题权重 2，把 BM25F 长度归一化从 0.75 降至 0.25 后，两组结果均为 1、2、4。此为合成样本回归，不能推断线上最优权重。

`node scripts/integration.mjs --external-world` 通过 79 项，真实临时 PostgreSQL、Redis 和 Manticore。验证中文、字段权重、前缀窗口、平台、左右时间边界和 API 凭据拒写。查询仅访问 Manticore。

## P2 接入与验收

[API 组装](../../src/apps/api-server.ts#L151)在开启检索时提供 `app.worldSearch`。服务只依赖 [Manticore 召回适配器](../../src/integrations/search-index/world-recall.ts)、[三表只读能力](../../src/modules/external-world/read.ts)与日志。采集开关、任务库、模型和转写不参与检索。既有 API 进程仍有自身的 PostgreSQL、Redis 启动依赖。

### 启用条件

1. 给 API 的 Manticore 角色授予 `world_articles_v1`、`world_source_blocks_v1` 和 `world_search_chunks_v1` 的读取权限。不要使用 Worker 写令牌。
2. API 设置 `WORLD_SEARCH_ENABLED=true`。Compose 通过 `WORLD_SEARCH_MANTICORE_URL` 与 `WORLD_SEARCH_MANTICORE_TOKEN` 传入独立连接。其他部署若未提供这两个变量，复用该 API 进程已有的 `MANTICORE_URL` 与 `MANTICORE_TOKEN`。单独填写新变量之一会拒绝启动。关闭检索开关即可回滚，不需要清理或重建数据。
3. 进程内受信任应用调用 [WorldSearchService](../../src/modules/external-world/search/service.ts#L43) 时，从授权结果提供 `{workload,platforms}`，不得转发客户端的身份声明。跨进程调用还要求部署方在 `buildApiServer` 中注入 `verifyWorldWorkload(socket)`，验证连接与服务白名单并返回授权平台。当前标准入口未注入验证器，默认不会注册这两条 HTTP 路由。测试注入的受控验证器只验证服务端的权限处理，不代表线上连接认证已经就绪。

### 内部调用

`POST /internal/v1/world/search` 的请求体示例

```json
{
  "query": "网球 发球机",
  "mode": "keyword",
  "strategy": "direct",
  "platforms": ["douyin"],
  "publishedFromMs": 1200,
  "publishedBeforeMs": 1500,
  "limit": 5
}
```

只有 `query` 必填。默认关键词直接检索、5 篇，最多 10 篇。问题最长 512 个码点，单个有效词最多 64 个码点，去重后取至多 24 词。过滤范围为请求平台与授权平台的交集。发布时间左闭右开，有任一时间条件就排除未知时间。调用方不能指定表、排序表达式、其他身份或当前未实现的策略。

在返回信封的 `data.items[].evidence[]` 中取得 `text`、`origin`、`rank`、`firstHop` 和 `citation`。将完整的 `citation` 作为 `POST /internal/v1/world/citations/read` 请求体。坐标沿用原文的 `articleId/part/start/end/hash`，UTF-16 左闭右开。回读检查平台授权、撤回标记、材料完整性和摘要，不依赖存活的分块 ID。仅允许可信应用调用，响应禁止缓存。

| 处理情况 | 可观察结果 |
| --- | --- |
| 有结果或确认无结果 | `ok/direct` 或 `empty/no_hits`，两种轮数均为 0 |
| 窗口耗尽、索引规格不匹配或取证时目录变化 | `partial/window_limit` 或 `partial/index_changed`，不得把空列表解释为全库无结果 |
| 不合法输入或连接未获授权 | 400 或 403。未注册路由时为 404 |
| 引用不存在、撤回、无权查看或与原文不匹配 | 404，不区分原因 |
| 依赖响应无效、原文损坏、存储不可用、超过 1.5 秒检索预算 | 502、503 或 504。终检失败不返回之前的命中 |

### 查询上限和一致性

[召回编排](../../src/modules/external-world/search/lexical.ts)先取 40 个候选，必要时扩大至 80，累计最多核验 80 个不同的 ID。只按最后一次前缀的顺序入池。候选池保留最多 16 片，优先保留请求数量内的不同作品。直接检索每篇最多返回两片，重叠覆盖较短区间 80% 的重复片合并。只读取准备返回的作品原文，多个分块共用的原文块只读一次。返回名次按可见证据连续编号。

[批量取证](../../src/modules/external-world/search/evidence.ts)校验构建、平台、时间和材料。取块后批量复查作品目录及撤回标记，跳过已失效作品，再核对块边界与哈希并恢复原文。本期没有历史模型判断，终检失效时直接省略相关作品并标明部分结果，不重跑多跳。覆盖范围截至最后一次成功目录读取，不承诺跨表快照或返回后的永久可见性。

### 最终验证

| 运行项 | 结果 |
| --- | --- |
| `pnpm run typecheck`、`pnpm run lint`、`docker compose --env-file .env config --quiet` | 通过 |
| `pnpm test --reporter=dot` | 148 个文件、1,956 项单元与契约测试通过。沙箱内本机监听出现 EPERM，允许回环监听后全量重跑通过 |
| `node scripts/integration.mjs --external-world` | 10 个文件、81 项隔离集成测试通过。临时容器已由测试脚本回收，开发库和现有数据卷未变 |

- [真实引擎测试](../../tests/integration/world-search.test.ts)覆盖实际分词、日期与平台过滤、API 凭据拒写、连续 44 个旧构建后的扩窗、跨块转写原文、重建并移除旧构建后的引用回读、撤回后的搜索和引用拒绝。最后一项通过实际 Fastify 内部路由和真实 Manticore 执行，认证结果由测试注入。
- [受控测试](../../tests/unit/world-search-service.test.ts)覆盖读块过程中撤回、换代和权限变化，模拟损坏、超时、断连、终检失败、窗口不足、重叠去重和跨块 emoji。[契约测试](../../tests/contract/world-search.test.ts)覆盖伪造身份、未知字段、拒绝类型转换、开关关闭与公开文档隔离。
- CodeGraph 与当前工作树源码复查了 API 组装、内部注册、目录读取、分块恢复、引用回读和已有入库调用方。App 只读参照见[记录](../app-reference.md)。本期未部署，未调用付费服务，不声称已完成真实语料评测或大规模压力测试。
