# 历史会话改名与删除验收

2026-12-12，在 Server 当前 worktree 完成后端验收。只读核对的 App 提交为 `535fcb2`，其 `lib/features/chat/data` 和 `domain` 下只有占位文件。客户端联调待上线前进行。[已确认的飞书方案](https://r1mn4zjib7v.feishu.cn/docx/O0LRdeMSdoolV9xh3PLczbTknyf#doxcncqFEXrFWeQr2vUD8nIDQ1V)

当前 App 通过 Agent 发送消息和读取历史。2026-12-24 移除了下面验收记录中的 Server 发送、消息、run 和 SSE 接口。[当前契约](../contract-compatibility.md#聊天正文关键词搜索2026-12-24)

## 2026-12-12 客户端契约

| 操作 | 行为 |
| --- | --- |
| `PATCH /api/v1/chat/conversations/{id}` | 请求体为 `{"title":"活动复盘"}`。首尾空白去除后接受 1–48 个 Unicode 码点。成功返回 200 和 `data.conversationId`、`data.title`。最后发言时间保持原值。手动命名后首条消息沿用该标题。 |
| `DELETE /api/v1/chat/conversations/{id}` | 首次受理返回 202 和 `data.conversationId`，后台处理中重复请求也返回 202。清理完成后重复请求返回 204 空响应。完成回执保留 7 天，到期回收后返回 404。 |
| 删除后访问 | 历史列表跳过该会话。消息、改名、发送、run 和新 SSE 订阅返回 404。已连接的 SSE 停止输出。重放创建和发送的旧幂等键也受可见性校验。未知 ID 或跨账号改名、删除均返回 404。 |

已在 Apifox 项目 8965877 的 main 分支 8771298 按路径查询，`/chat/` 匹配条目为零。

## 清理和故障处理

API 在同一事务设置会话删除时间并写入唯一清理回执。Scheduler 检查到期记录，通过 Redis 唤醒 maintenance Worker。Worker 每批处理最多 64 个轮次，通过任务行锁与解析回调及回复发布串行。已排队任务取消，未完成投递作废。PDF 的在途回调可用作终态凭据，删除后的正文不再入库。

生成请求发出前持久登记 run ID。已发出的流继续读到上游终态，删除后的分片和最终答案不再落库。Worker 核实 thread 归属、调用 HuoX 的私网 thread 删除接口，再通过 GET 确认目标已消失。成功后移除会话业务行并清除回执上的会话凭据。清理只撤销 `chat_message` 引用，保留资产、工作记忆和任务审计。Resource 最后一条引用移除后，由原有存储任务执行原件回收。

如果上游已经接受请求，但连接中断且终态未知，回执的 `cleanup_error` 为 `CHAT_AGENT_SETTLEMENT_PENDING`。这类回执须结合 Agent 的运行终态对账。只读到 thread 当前不存在无法排除迟到写入。Agent 接口不可达或身份校验失败时，回执保留并重试。发布时需要运行 0038 迁移，并让 API、Scheduler 和 Worker 都使用新版本后再开放删除入口，避免旧 Worker 绕过删除检查。

## 实测证据

- 真实 PostgreSQL、Redis、BullMQ 和服务角色权限。冻结本地 HTTP 模型替身的回复，读取第一段 SSE 后发起删除。原 SSE 结束，旧 run 和发送回执均不可访问。恢复生成后，本地任务为 cancelled，迟到文本没有重新落库，目标 thread 完成清理。
- 原图同时属于聊天和已保存资产。删除后通过资产详情和 Resource 播放地址读取接口验证仍可用，原图字节在对象存储替身中保留。仅聊天引用的文件只生成一个回收任务，执行后原件和 Resource 行均已回收。同时提交资产保存与聊天引用释放，校验资产和计数的一致性。
- PDF 解析途中删除，随后送达的回调只记录终态，任务收敛为 cancelled。清理完的回调 URL 返回 404。模拟远端路由错误、DELETE 已执行但响应丢失，以及 Worker 重启，验证同一回执可续清。
- 使用与 `huahuo-agent` 提交 `e1cd3ca` 对齐的 Mastra 原生 GET/DELETE handler、Memory 和 PostgreSQL 适配器。为同一用户创建两个 thread 和各自消息并写入 resource 级工作记忆。通过 Server 的 HTTP 清理客户端删除一个 thread 两次。检查该 thread 和消息已消失，另一条 thread 及消息仍在，从它读取的工作记忆内容一致，用户 resource 整条记录逐字段一致。该项使用本地 HTTP 接线，线上 Agent 网关和付费模型未参与。[Mastra 验收脚本](../../tests/support/mastra-chat-history.mjs)
- 0036 升级至 0037、0038 后重复执行迁移，确认无重复应用，业务 schema 物理外键为零。Node 26.11.0 下 `pnpm typecheck`、`pnpm lint` 通过。定向集成回归通过 34 项。另有独立的原生 Mastra 检查。[聊天回归](../../tests/integration/chat.test.ts) · [PDF 回调回归](../../tests/integration/document-extraction.test.ts)

复验时运行 `node scripts/.chat-verification.mjs --mastra-fixture=/absolute/path/to/fixture`。fixture 目录需安装 `@mastra/server@1.87.0`、`@mastra/core@1.87.0`、`@mastra/memory@1.42.0` 和 `@mastra/pg@1.39.0`。脚本创建本次专属的临时数据库和 Redis，结束后回收。

## 2026-12-18 原生 HuoX 会话列表

App 的花火历史列表改用现有 `GET /api/v1/chat/conversations`，按 `nextCursor` 分页。选中行的 `conversationId` 直接用于 Mastra 的原生消息详情接口。

Agent 在 Mastra 持久化 App 父线程的用户消息后，通过私网登记接口上报同一 ID、首条消息标题及已保存的消息时间。API 按会话 ID 串行处理登记与删除，首次插入，后续推进活跃时间，保留手动标题，并使用已删除回执阻止迟到登记。登记同时设置 `agent_contacted`，复用既有 Worker 线程清理。使用原表和历史索引，无新增迁移。

本地隔离联调由 Flutter 聊天页实际发送两轮，Server 与 Agent 使用各自的临时 PostgreSQL 数据库，Server 同时使用隔离 Redis，模型使用本地 HTTP 替身。两轮发送后分别读取 Server 列表，均只有同一个父线程 ID，第二轮活跃时间推进。App 点开列表行，通过 Mastra 原生消息接口展示两条用户消息及两条助手回复。集成回归还验证重复登记、迟到时间、跨账号、手动标题、删除后重试和现有时间/ID 游标。

## 聊天回复沉淀

### App 接入

核对 App 远端 [保存按钮](https://github.com/kyriswu/huahuo-ai/blob/13333cd30ea883e3a13d0d0169ad9ff56b856fa7/lib/features/chat/presentation/cd_huahuo_chat_page.dart#L461-L512) 和 [创建请求](https://github.com/kyriswu/huahuo-ai/blob/13333cd30ea883e3a13d0d0169ad9ff56b856fa7/lib/features/home/data/cd_content_asset_repository.dart#L714-L746)。原实现仅在页面内存记录保存状态。Server 部署后，App 在保存回复时将下列参数传给 `POST /api/v1/content-assets`，保留登录凭证和 `X-Idempotency-Key`，重试同一请求沿用原键。

```json
{
  "title": "短视频选题",
  "sourceKind": "ai_chat",
  "assetKind": "creative",
  "parts": { "raw": "第一期讲解如何选择拍摄机位。" },
  "chatSource": { "threadId": "thread-001", "messageId": "reply-001" }
}
```

- 本功能仅用于 HuoX 主会话。两个 ID 使用 1～255 个字符的非空字符串。消息 ID 取已保存的 assistant 消息的 `id`。流结束后未拿到该 ID 时先刷新历史，不能用 runId、用户消息 ID 或本地临时 ID 替代。省略 `assetKind` 时默认 creative，`parts.raw` 提交非空 Markdown。
- HTTP 200 后用 `data.contentAssetId` 标记已沉淀。换幂等键重复保存仍返回同一资产，原内容不覆盖。同键改参数沿用 409 `IDEMPOTENCY_CONFLICT`。
- 400 `CHAT_SOURCE_INVALID` 或 `BAD_REQUEST` 检查字段、类型、正文是否为空及是否误传 `sourceId`。404 `CHAT_REPLY_NOT_FOUND` 刷新历史确认回复可见。409 `CHAT_ASSET_DELETED` 引导恢复原资产。503 `CHAT_SOURCE_UNAVAILABLE` 稍后重试。
- 旧版请求不带 `chatSource` 仍可创建，但不按消息去重。历史数据不回填，查询无关联时返回 `not_saved`，因此历史回复仍有可能另存一次。

### Agent 接入

Server 在数据库事务前用受信身份调用 HuoX 的 `GET /api/memory/threads/{threadId}/messages`，参数为 `agentId=huox`、`perPage=1` 和 JSON 编码的 `include=[{"id":"reply-001","threadId":"thread-001"}]`。Agent 复用 HuoX 历史列表的主会话范围及原生鉴权，`messages[]` 保留 `id`、`threadId`、`role` 和归属用户的 `resourceId`。校验回复来源，资产正文取自 App 的 `parts.raw`。

Agent 读取历史时通过受信身份调用内部 `POST /internal/v1/chat/message-assets/query`。请求只传 `threadId` 和 `messageIds`，每批 1～100 个。Server 只查本地资产，不再请求 Agent。请求中重复 ID 按首次出现顺序去重。

```json
{
  "success": true,
  "data": {
    "threadId": "thread-001",
    "items": [
      {"messageId":"reply-001","assetSave":{"status":"saved","contentAssetId":"7c5373cd-78ed-4ff4-b948-078e851da949"}},
      {"messageId":"reply-002","assetSave":{"status":"not_saved","contentAssetId":null}}
    ]
  },
  "traceId": "example-trace"
}
```

Agent 将 `assetSave` 合入对应的 assistant 消息。App 在 `saved` 时打开已有资产，`deleted` 时按原资产 ID 引导恢复，`not_saved` 时允许沉淀。Agent 查询失败时降级为 `unknown`，App 提示刷新，避免自动创建。

### 验收证据

测试发布分支在 `6aa5aa57` 上验证。使用独立 PostgreSQL、Redis 和 Manticore 运行 `pnpm test:integration --ci-group=remaining`、`--ci-group=workflows`、`--ci-group=funasr`，合计 977 项通过、21 项跳过。聊天 19 项和资产 37 项全部通过，覆盖不同幂等键并发、删除恢复、来源伪造、跨账号与跨线程隔离。数据库演练基准及候选均为 0079，未执行新迁移。旧版聊天专用脚本缺少 Manticore，首次有 29 项失败，上述三个标准分组已覆盖重验。

API 集成测试使用 HuoX HTTP 和 OSS 替身。另用 Agent 依赖中的 Mastra 原生处理器和隔离 PostgreSQL 验证指定较早回复、拒绝错误用户或线程、删除重试。未运行完整的 Agent 进程或 App，未调用外部模型。

2026-12-22 本地双端联调以 Server `ce40c1bd` 和 Agent `a279ea8` 为基线，使用临时 PostgreSQL（两个独立数据库）、Redis、实际 Fastify API/Worker 和 Mastra HTTP 运行时，模型调用由本地 HTTP 替身响应。Server 聊天集成 19 项及 Agent 消息状态、线程和 Mastra 运行时回归 23 项全部通过。模拟 App 通过 Server JWT 入站鉴权发起两轮 HuoX 对话后沉淀第一轮回复，验证四次并发提交只创建一个资产、列表与详情可读、创建事件仅一次、普通初次纲要任务经 Redis 与 Worker 成功生成并保存。历史回显由 Agent 实时读取，删除和恢复继续使用原资产 ID。独立 Agent 本身仍可聊天，标记为独立 Agent 的线程无法通过 HuoX 沉淀。客户端实机接入及目标环境部署待后续验收。

## 会话摘要联调

App 调用 `GET /api/v1/chat/conversations`，读取 `data.items[].summary`。有摘要时显示纯文本，旧会话和暂未生成摘要的会话返回 `null`。联调期间也应兼容旧环境省略此字段。列表读取本地会话表，按最近用户消息时间和会话 ID 分页。

### Agent 回调

HuoX 保存父线程消息后，沿用受信身份和 `POST /internal/v1/chat/conversations/record`。可先登记会话，在回答完成后异步总结累计对话，再用同一组字段补写摘要。普通聊天与排队附件均使用原生消息 ID 和对应的 run ID 登记。只向当前用户的父线程回写用户可见的摘要。

```json
{
  "conversationId": "780bf360-753d-46e5-a46e-000000000001",
  "title": "短视频创作",
  "messageAt": "2026-12-18T11:00:00.000Z",
  "summary": "确定了健身视频的选题和开场白，下一步是列出拍摄清单。"
}
```

- 继续传必填的 `conversationId`、`title`（最多 48 个 Unicode 码点）、`messageAt`。后者取摘要覆盖的最后一条用户消息的保存时间，补写和重试使用相同原值。新增 `summary` 可选，传入上限 500 个 Unicode 码点，建议 1～2 句。省略、`null`、空白字符串均保留原摘要。
- Server 按 `messageAt` 单独记录摘要进度。同一时间首次有效摘要生效，旧摘要和重复回调均保留已有结果。更新的消息尚未生成摘要时，列表可先展示上一次摘要。补写保留手动标题，最近发言时间只向前推进。
- 成功返回 HTTP 200 和 `data.conversationId`。400 表示格式、长度或空字符校验失败，401 表示受信身份或会话失效，404 表示跨账号或会话已删除。网络错误可重试原请求。摘要生成失败时仍应登记用户消息。

### 测试分支验收

在独立 PostgreSQL 上从 0077 升级至 `0078_chat_conversation_summary.sql`，重复执行无新增迁移。验收 SQL 检查两列类型及可空性、API 读写权限、摘要约束和会话历史索引。

使用真实隔离 PostgreSQL 和 Redis，`tests/integration/chat.test.ts` 的 17 项测试通过。旧版 API 登记 SQL 在新表上插入会话时摘要为空，新版补写后旧版再登记也会保留摘要。覆盖延迟回调、重复上报、标题保护、跨账号、删除和长度边界。Agent、OSS 使用替身，真实摘要生成和 App 展示仍需联调。

## 2026-12-26 会话列表读取

只读核对 App `be62372` 的 `lib/features/chat/presentation/cd_huahuo_chat_history.dart:74–81` 和 `lib/features/chat/data/cd_huahuo_chat_api.dart:533–580`，文件 SHA-256 前 16 位分别为 `4b2417ac060da620`、`62cc32ed7b80de3b`。花火主会话请求 `GET /api/v1/chat/conversations?limit=20`，续页传入 `cursor`。客户端解析 `items`、`nextCursor` 和可选的 `pendingRunId`。

列表读取不依赖动态策略，跳过运行配置查询。单条 SQL 复用 `activeSessionSql` 检查账号和会话，再读取该账号的会话和待处理任务。会话失效返回 401，有效会话的空页返回 200 和空数组。查询计划使用 `chat_conversations_history` 和 `chat_turns_conversation_id_turn_no_key`。接口契约未变。

本机隔离 PostgreSQL 17.9、Redis 7.4.8 和 Manticore，基线 `06de65a4`。同一账号数据、同一进程内交替执行新旧 Fastify `inject`，每种实现预热 60 次后采样 500 次，逐条核对响应数据。每次请求的数据库往返由 5 次降为 1 次，原有 5 次包括运行配置、BEGIN、会话校验、列表查询和 COMMIT。

| 会话总数 | 原中位数（毫秒） | 新中位数（毫秒） | 原 P95（毫秒） | 新 P95（毫秒） |
| ---: | ---: | ---: | ---: | ---: |
| 3 | 1.598 | 0.514 | 3.759 | 1.487 |
| 40 | 1.681 | 0.573 | 2.585 | 1.002 |

耗时只覆盖 Server 请求处理。网关、移动网络、客户端本地恢复与绘制未计入。聊天和运行配置集成测试 51 项通过，公共 API 单元及契约测试 19 项通过。类型检查、改动文件 ESLint 和 `git diff --check` 通过。未部署。
