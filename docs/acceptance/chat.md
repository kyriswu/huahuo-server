# v0.3.0 单输入聊天联调

2026-12-12 按飞书 4.10 实现文字、单图和单文件。Server 管理账号下的会话、消息和运行。一个会话对应一个由 Server 分配的 HuoX thread，每一轮只发当轮内容。图片和文件经准备后以文本进入同一 thread，下一条文字可以追问上一份材料。[飞书方案](https://r1mn4zjib7v.feishu.cn/docx/O0LRdeMSdoolV9xh3PLczbTknyf#doxcnIW9OtZvKwVXo1mQyvZ8RWe)

## App 调用顺序

以下路径使用前缀 `/api/v1/chat`。沿用登录态和宿主网关鉴权，创建会话与发送消息均携带 `X-Idempotency-Key`。网络重发沿用原键和原请求体。

| 请求 | 成功结果 |
| --- | --- |
| `POST /conversations`，请求体 `{}` | 201，返回 `conversationId` |
| `POST /conversations/{id}/messages` | 202，返回 `conversationId`、`messageId`、`runId`。此时消息已入库，回答在后台生成 |
| `GET /runs/{runId}/events` | SSE，`delta` 携带新增文字，`result` 携带完整回答，`error` 携带运行状态和错误码。事件有递增的数字 ID，重连带 `Last-Event-ID`，收到终态后关闭订阅 |
| `GET /runs/{runId}` | 返回 `state`、`phase`、`answer`、`errorCode` 和消息标识。完成后以完整 `answer` 为准 |
| `GET /conversations/{id}/messages` | 最近若干轮按时间正序展示。使用 `nextCursor` 向前翻页。`limit` 按轮计数，每轮有用户消息和已完成的助手回复 |
| `GET /conversations` | 返回会话标题和最近发送时间，按最近优先排列。下一页传服务端原样返回的 `nextCursor` |

每次发送只选择表中一行。图片、文件沿用现有上传和完成确认流程，完成后的 `resourceId` 可直接使用。

| 输入 | 请求体示例 | 材料准备 |
| --- | --- | --- |
| 文字 | `{"input":{"type":"text","text":"记住这次活动在周五"}}` | 直接发送。继续讨论时沿用同一个会话 ID |
| 单图 | `{"input":{"type":"image","resourceId":"<图片 UUID>"}}` | 校验原文件归属、对象版本、格式与文件头，复用单图解读服务。HuoX 收到图片描述，描述遗漏的细节需用户另行确认 |
| 单文件 | `{"input":{"type":"file","resourceId":"<文件 UUID>"}}` | TXT 读 UTF-8 正文。PDF 以绑定版本的原文件提交现有解析服务，消费解析结果后，将可读正文交给 HuoX |

本轮采用以下 Server 上限。JPEG、PNG、WebP、GIF 和 PDF 每份最多 20 MiB，TXT 最多 200,000 字节。单条文字最多 50,000 个字符，提取后的正文最多 50,000 个 UTF-16 码元。超出范围时提示用户缩小材料。目标部署的模型上下文、实际可处理的扫描件和加密 PDF 仍需联调。

## 状态与恢复

- `phase` 为 `preparing`、`generating` 或 `completed`。失败时保留发生阶段和错误码。解析失败可修正文件后重新发送，已认领的原文件和该条历史保留。聊天附件作为 Resource 使用。
- 同一会话同时只处理一轮。正在运行或结果待核对时，新的发送返回 409 `CHAT_REPLY_IN_PROGRESS`。其他账号读取会话、附件或运行返回 404。
- 返回 400 时保留草稿。常见原因包括空白文字、图文同发、一次多个文件、类型和资源不匹配。超出上传材料上限返回 413。已受理的任务通过运行状态报告文件头不符、UTF-8 解码失败、正文为空或提取结果超限。
- 断开 SSE 后 Worker 继续工作。HuoX 返回明确结束标记时才保存最终回答。已发送的请求遇到断流或结果不明时，运行进入 `reconciling`，同一会话暂停新发送，直至结果核对。原生 stream 缺少按 Server 运行 ID 查询结果的回执，本轮保留待核对状态。
- Agent 源码将聊天历史绑定到 thread，并将用户主动维护的语言风格档案放在账号级 working memory。新会话使用新的 thread，验收时应分别核对历史消息隔离和账号资料的复用行为。[HuoX 配置](https://github.com/kyriswu/huahuo-agent/blob/test/src/mastra/agents/huox.ts)

## 开发验收

| 范围 | 证据 |
| --- | --- |
| 会话与队列 | 使用真实 Fastify 路由、PostgreSQL、Redis/BullMQ、运行角色和 Worker，本地 HTTP 替身实现 HuoX 流协议。验证两轮追问、新会话、跨账号访问、并发幂等、运行互斥、SSE 断点回放、流中断保留待核对状态 |
| 单材料 | 图片解读和 OSS 使用测试替身。TXT 验证临时上传回执认领、按版本读取和解码失败。PDF 验证本地解析服务替身接收上传、回调、恢复和消费。有正文时可继续追问，空正文时保留附件。解析期间登录失效时，Worker 消费已受理的回执，停止保存正文和调用 HuoX |
| 数据库 | 在独立 PostgreSQL 中从 0035 升级至 0036，重复迁移为空操作，验证三张聊天表的索引及 public schema 物理外键数为 0 |
| 目标环境 | 本机没有运行中的 HuoX 容器。真实 Agent、模型、OSS、文档解析节点以及 App 端到端验收待执行。Worker 需要能访问配置的 HuoX 私网地址，处理 PDF 时还需要可用的解析节点和回调地址 |

使用 Node 26.11.0。TypeScript 和 lint 通过，单元及契约测试通过 1,592 项。聊天、文档解析、单图解读、基础定位四组相关集成测试通过 61 项，其中 7 项直接覆盖聊天。真实 Docling 图片 OCR 和 Milvus 用例因本次未配置对应依赖而跳过。

App 源码核对基于同级仓库提交 `535fcb2`，`lib/features/chat/data` 和 `domain` 当前只有占位文件。联调时首轮可发一个临时代号，第二轮询问该代号，再用新会话重复提问。图片和 PDF 分别选取带独特日期的材料，验收默认摘要、日期追问及断线后重进。[聊天集成测试](../../tests/integration/chat.test.ts) · [PDF 回调测试](../../tests/integration/document-extraction.test.ts) · [增量迁移](../../migrations/0036_chat_conversations.sql)
