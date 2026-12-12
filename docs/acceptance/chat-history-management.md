# 历史会话改名与删除验收

2026-12-12，在 Server 当前 worktree 完成后端验收。只读核对的 App 提交为 `535fcb2`，其 `lib/features/chat/data` 和 `domain` 下只有占位文件。客户端联调待上线前进行。[已确认的飞书方案](https://r1mn4zjib7v.feishu.cn/docx/O0LRdeMSdoolV9xh3PLczbTknyf#doxcncqFEXrFWeQr2vUD8nIDQ1V)

## 客户端契约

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
