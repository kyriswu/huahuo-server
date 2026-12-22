# v0.3.0 聊天消息与附件联调

2026-12-12 按飞书 4.10 实现文字、单图和单文件。Server 管理账号下的会话、消息和运行。一个会话对应一个由 Server 分配的 HuoX thread，每一轮只发当轮内容。文字可以随一张图片或一个文件一起发送，同属一条用户消息、一个 run。[飞书方案](https://r1mn4zjib7v.feishu.cn/docx/O0LRdeMSdoolV9xh3PLczbTknyf#doxcnIW9OtZvKwVXo1mQyvZ8RWe)

## App 调用顺序

以下路径使用前缀 `/api/v1/chat`。沿用登录态和宿主网关鉴权，创建会话与发送消息均携带 `X-Idempotency-Key`。网络重发沿用原键和原请求体。

| 请求 | 成功结果 |
| --- | --- |
| `POST /conversations`，请求体 `{}` | 201，返回 `conversationId` |
| `PATCH /conversations/{id}` | 传 `{"title":"复盘"}`，200 返回最终标题和 conversationId。去除首尾空白后限 1–48 个 Unicode 码点，手动命名保留历史排序及首发后的标题 |
| `DELETE /conversations/{id}` | 首次受理和处理中重试返回 202。清理完成后七天内重试返回 204 空响应。未知会话或跨账号请求返回 404 |
| `POST /conversations/{id}/messages` | 202，返回 `conversationId`、`messageId`、`runId`。此时消息已入库，回答在后台生成 |
| `GET /runs/{runId}/events` | SSE，`step` 携带执行步骤快照，`delta` 携带新增文字，`result` 携带完整回答，`error` 携带运行状态和错误码。事件有递增的数字 ID，重连带 `Last-Event-ID`，收到终态后关闭订阅 |
| `GET /runs/{runId}` | 返回本轮入库时间 `startedAt`、`state`、`phase`、`answer`、`errorCode` 和消息标识。完成后以完整 `answer` 为准 |
| `GET /conversations/{id}/messages` | 最近若干轮按时间正序展示。使用 `nextCursor` 向前翻页。`limit` 按轮计数，已收到的正文或步骤可在该轮助手消息回看 |
| `GET /conversations` | 返回会话标题、[可空摘要](chat-history-management.md#会话摘要联调)和最近发送时间，按最近优先排列。下一页传服务端原样返回的 `nextCursor` |

图片和文件输入可带一个非空的可选字段 `input.text`，历史接口在同一条用户消息的 `input` 中返回该字段。图片、文件沿用现有上传和完成确认流程，完成后的 `resourceId` 可直接使用。

| 输入 | 请求体示例 | 材料准备 |
| --- | --- | --- |
| 文字 | `{"input":{"type":"text","text":"记住这次活动在周五"}}` | 直接发送。继续讨论时沿用同一个会话 ID |
| 单图 | `{"input":{"type":"image","resourceId":"<图片 UUID>"}}` | 校验原文件归属、对象版本、格式与文件头，复用单图解读服务。HuoX 收到图片描述，描述遗漏的细节需用户另行确认 |
| 单文件 | `{"input":{"type":"file","resourceId":"<文件 UUID>"}}` | TXT 读 UTF-8 正文。PDF 以绑定版本的原文件提交现有解析服务，消费解析结果后，将可读正文交给 HuoX |
| 图文提问 | `{"input":{"type":"image","resourceId":"<图片 UUID>","text":"报名日期是哪天？"}}` | Worker 核权、校验文件头，向 HuoX 的一条 user 消息发送文字块和绑定对象版本的签名原图 URL |
| 文件提问 | `{"input":{"type":"file","resourceId":"<文件 UUID>","text":"合同的截止日期是哪天？"}}` | Worker 将问题与提取后的正文分字段放入同一条消息；提取失败时结束该轮 |

本轮采用以下 Server 上限。JPEG、PNG、WebP、GIF 和 PDF 每份最多 20 MiB，TXT 最多 200,000 字节。单条文字最多 50,000 个字符，提取后的正文最多 50,000 个 UTF-16 码元。超出范围时提示用户缩小材料。目标部署的模型上下文、实际可处理的扫描件和加密 PDF 仍需联调。

## 状态与恢复

- `phase` 为 `preparing`、`generating` 或 `completed`。失败时保留发生阶段和错误码。解析失败可修正文件后重新发送，已认领的原文件和该条历史保留。聊天附件作为 Resource 使用。
- 同一会话同时只处理一轮。正在运行或结果待核对时，新的发送返回 409 `CHAT_REPLY_IN_PROGRESS`。其他账号读取会话、附件或运行返回 404。
- 返回 400 时保留草稿。常见原因包括空白文字、视频、一次多个文件、类型和资源不匹配。超出上传材料上限返回 413。已受理的任务通过运行状态报告文件头不符、UTF-8 解码失败、正文为空或提取结果超限。
- 断开 SSE 后 Worker 继续工作。HuoX 返回明确结束标记时才保存最终回答。已发送的请求遇到断流或结果不明时，运行进入 `reconciling`，同一会话暂停新发送，直至结果核对。原生 stream 缺少按 Server 运行 ID 查询结果的回执，本轮保留待核对状态。
- Agent 源码将聊天历史绑定到 thread，并将用户主动维护的语言风格档案放在账号级 working memory。新会话使用新的 thread，验收时应分别核对历史消息隔离和账号资料的复用行为。[HuoX 配置](https://github.com/kyriswu/huahuo-agent/blob/test/src/mastra/agents/huox.ts)

## 合并 test 后的迁移顺序（2026-12-19）

保留 `test@174f0fe` 的 0001 至 0065。将 `liuyucheng@5def358` 的两份聊天迁移从 0056、0057 顺延到 0066 附件提问 和 0067 步骤快照，SQL 内容不变。已使用开发分支旧编号的库须保留对应代码和账本，不能改写已执行的迁移记录。

用[升级验证脚本](../../scripts/.chat-verification.mjs)在隔离 PostgreSQL、Redis 上从 0065 升级，仅应用 0066、0067，重放无新增迁移。核对聊天索引 11 个，public schema 物理外键为 0。聊天、解析回调与任务投递定向测试通过 70 项，另有 74 项未匹配筛选条件。外部服务使用本地替身。

通过 CodeGraph 和源码复核聊天路由、Worker 与任务失败处理。任务保留上游重试等待时间，聊天在租约内核对外部调用标识后处理明确拒绝，断流仍进入待核对状态。只读核对同级 App `535fcb2`，未找到上述会话和运行接口的直接调用，真机联调待验证。

## 合并 test 的迁移顺序（2026-12-16）

本次合并保留 `test@9c2a18e` 的 0001 至 0055。将 `liuyucheng@5594ecb` 的两份聊天迁移顺延，SQL 内容不变。

| 功能 | 合并前 | 合并后 |
| --- | --- | --- |
| 附件提问 | 0052 | 0056 |
| 步骤快照 | 0053 | 0057 |

2026-12-16 在隔离 PostgreSQL 和 Redis 上从 0055 升级，首次仅应用 0056 和 0057，重放无新增迁移。核对聊天索引 11 个，public schema 物理外键为 0。聊天、解析回调及任务投递定向测试通过 59 项，另有 55 项未执行。FunASR 组通过 48 项。外部服务使用本地替身。Node 26.11.0 下类型检查、冲突文件 ESLint、构建和 1,673 项单元及契约测试通过。

基础定位沿用 test 的 0048 至 0051，开发分支原先合在 0050 的变更已由这四份迁移完成。已使用原开发分支编号建库的环境需保留对应代码和账本，不能套用此序列或改写历史校验和。

[聊天升级验证](../../scripts/.chat-verification.mjs) 从第一份聊天增量的前一版建库。2026-12-15 合并时从 0051 仅执行 0052、0053，重放为空操作，聊天相关索引共 11 个，public schema 无物理外键。验证使用隔离 PostgreSQL、Redis 及本地服务替身，匹配的 47 项均通过。Node 26.11.0 下类型检查、ESLint、构建及 1,658 项单元与契约测试通过。常规集成组通过 729 项、跳过 24 项，转写组通过 46 项。

任务失败处理沿用 test 的 Worker 绑定。聊天收到明确拒绝时在任务租约内核对外部调用标识，断流时仍进入待核对状态。PDF 解析回调与 Worker 统一从 ingestion 模块识别请求。已复核同级 App 535fcb2 和服务端调用链。

## 开发验收

| 范围 | 证据 |
| --- | --- |
| 会话与队列 | 使用真实 Fastify 路由、PostgreSQL、Redis/BullMQ、运行角色和 Worker，本地 HTTP 替身实现 HuoX 流协议。验证两轮追问、新会话、跨账号访问、并发幂等、运行互斥、SSE 断点回放、流中断保留待核对状态 |
| 单材料 | 图片解读和 OSS 使用测试替身。TXT 验证临时上传回执认领、按版本读取和解码失败。PDF 验证本地解析服务替身接收上传、回调、恢复和消费。有正文时可继续追问，空正文时保留附件。解析期间登录失效时，Worker 消费已受理的回执，停止保存正文和调用 HuoX |
| 数据库 | 在独立 PostgreSQL 中从 0035 升级至 0036，重复迁移为空操作，验证三张聊天表的索引及 public schema 物理外键数为 0 |
| 目标环境 | 本机没有运行中的 HuoX 容器。真实 Agent、模型、OSS、文档解析节点以及 App 端到端验收待执行。Worker 需要能访问配置的 HuoX 私网地址，处理 PDF 时还需要可用的解析节点和回调地址 |

使用 Node 26.11.0。TypeScript 和 lint 通过，单元及契约测试通过 1,592 项。聊天、文档解析、单图解读、基础定位四组相关集成测试通过 61 项，其中 7 项直接覆盖聊天。真实 Docling 图片 OCR 和 Milvus 用例因本次未配置对应依赖而跳过。

App 源码核对基于同级仓库提交 `535fcb2`，`lib/features/chat/data` 和 `domain` 当前只有占位文件。联调时首轮可发一个临时代号，第二轮询问该代号，再用新会话重复提问。图片和 PDF 分别选取带独特日期的材料，验收默认摘要、日期追问及断线后重进。[聊天集成测试](../../tests/integration/chat.test.ts) · [PDF 回调测试](../../tests/integration/document-extraction.test.ts) · [增量迁移](../../migrations/0037_chat_conversations.sql)

附件提问在原开发分支使用编号 0037，后续合并顺延至 0052，2026-12-16 顺延至 0056。隔离 PostgreSQL、Redis 及本地 Agent/解析服务替身下，聊天和文档解析相关测试通过 54 项，环境相关用例跳过 2 项。覆盖图文同条直传、TXT/PDF 提问、历史回读和幂等重发。目标环境还需验证部署的视觉模型以及同一 thread 在原图签名过期后的追问表现。

## 执行步骤、续读与 Agent 联调

核对 HuoX 的 `test@e1cd3ca`、锁定的 Mastra Core / Server 1.87.0，以及 Agent 接口在 Apifox 的「正文与工具事件示例」。示例有 `start → tool-call → tool-result → text-delta → finish`。Mastra 源码另有可选的 `reasoning-start/end`、`tool-error` 和临时工具结果，具体轮次取决于模型和执行路径。[HuoX 配置](https://github.com/kyriswu/huahuo-agent/blob/e1cd3cab93a1c26911161b40581cff37cf9f09da/src/mastra/agents/huox.ts) · [App 需求](https://r1mn4zjib7v.feishu.cn/wiki/MmJ0w4f9giqo1HkvNLlcXABOn4f)

| 上游证据 | App 收到的 `step` |
| --- | --- |
| 根运行 `start` 与最终 `finish` | `kind=agent`，`agentId=huox`、`agentName=HuoX`。上游提供时保留 `agentRunId` 和 `agentMessageId`。App 按 Server 的 `runId` 请求接口 |
| 带分段 ID 的 `reasoning-start/end` | `kind=reasoning` 及观察到的起止时间，可显示“思考中”和耗时。没有阶段事件时展示运行状态。思考正文不进入事件库 |
| `tool-call`、最终 `tool-result` 或 `tool-error` | `kind=tool`、`toolName`、`toolCallId`。最终结果含 `isError=true` 或收到工具错误时返回 `failed`、`errorCode=CHAT_TOOL_FAILED`。临时结果不结束步骤 |
| `skill.args.name`、`skill_read.args.skillName` | 命中 HuoX 已配置的公开名称时返回 `requestedSkill`，UI 可显示“请求加载技能”或“读取技能资料”。工具正常返回也可能携带未找到的提示 |
| 检索工具的 `result.results` 数组 | 返回 `resultCount`。花火知识检索还将 `sourceType=content_asset` 的 `documentKey` 去重。读取时按当前账号与资产状态查出 `sources[{contentAssetId,title}]`，排序沿用首次命中顺序。检索命中和最终回答采用的引用分别计量 |

同一轮内用 `stepId` 覆盖同一步骤，保留首次出现的顺序。时间为 Server 收到对应帧的 UTC 时间，可用 `endedAt - startedAt` 显示耗时。缺起点或终点时省略相应时间。每轮最多记录 256 个不同步骤，超出后继续传正文并更新已记录的步骤。`running` 表示已观察到开始，`completed` 表示收到正常终态，`failed` 表示已知工具失败，`unknown` 表示未收到结果。Worker 意外退出时，可留下最后一次 `running` 快照，App 应同时检查运行状态，在 `reconciling` 时显示“结果待核对”。智能体数量按 agent 步骤的 `agentId` 去重，工具次数按工具步骤的 `toolCallId` 去重。

`GET /api/v1/chat/runs/{runId}/events` 的 `step`、`delta` 共用数字游标。App 处理完事件再记录其 ID，重连时在同一 URL 发送 `Last-Event-ID`。最终 `result/error` 也占用一个 ID，读完后再次连接返回空流。该游标独立于 Agent 原生 observe 接口的 index/offset。

```text
id: 4
event: step
data: {"stepId":"tool:call_search_01","kind":"tool","agentId":"huox","agentName":"HuoX","toolCallId":"call_search_01","toolName":"onlineSearch","status":"completed","startedAt":"2026-12-12T08:00:00.000Z","endedAt":"2026-12-12T08:00:01.200Z","resultCount":2}
```

`GET /api/v1/chat/conversations/{id}/messages` 在助手消息的 `steps[]` 返回各步骤最新快照，并返回已保存的正文。中断的回复保留部分正文和步骤，最终答案以成功运行的 `answer` 为准。旧回复仍可回看，步骤为 `[]`。运行详情与历史消息的 `startedAt` 为该轮受理时间，可用于尚在准备附件时的计时。

### 给 Agent 团队的字段清单

| 需要支持的展示 | 建议 Agent 提供的公开事件字段 |
| --- | --- |
| 子智能体参与和层级 | 每次调用发出稳定 `invocationId`，携带 `agentId`、`agentName`、`parentInvocationId`、所属 `runId`、`stepId`。子智能体内的工具与技能带同一所属调用 ID，支持嵌套、并行和同一智能体多次调用 |
| 技能实际使用 | `skillId`、`skillName`、可选 `version`、所属 `invocationId/stepId`，并明确区分发现、加载、实际应用与失败，给出机器可读的结果 |
| 时间、详情和失败原因 | 产生事件时的 `startedAt/endedAt`、状态、安全的 `summary` 及可展示 `errorCode`。结束事件应能与开始事件配对，并在原生续读后保持同一 ID |
| 回答实际引用的资产 | 如需显示“本回答引用”，请在输出阶段给出已采用的 `contentAssetId` 及所属步骤。Server 可按当前可见性补标题 |

本轮聊天与文档解析集成测试共 56 项通过、2 项依赖特定环境的用例跳过。覆盖活动 SSE 断开后单次派发、同游标续读、工具并行与重复帧、上游中断、历史快照、跨账号与已删除资产过滤。测试使用真实隔离 PostgreSQL / Redis 和回环 Agent 替身，public schema 外键数为 0。原开发分支的步骤快照迁移编号为 0038，后续合并顺延至 0053，2026-12-16 顺延至 0057。

## 历史会话管理验收

App 从 Server 的 `data.items[].conversationId` 取得改名和删除的 ID。仅经 Agent 直连创建的 thread 仍需按账号接管，单凭客户端传入的 thread ID 无法取得操作权。只读核对的本地 App main（535fcb2）聊天 data、domain 目录为占位，真机联调单独验收。

删除事务同时隐藏会话并写入持久回执。后续历史、运行、分片和步骤均按会话可见性查询。Scheduler 唤醒 maintenance Worker，Worker 释放聊天对 Resource 的引用，并核实目标 thread 的用户归属。已发出的生成须等到终态后清理 thread；上游终态未知时保留回执待对账。独立 ContentAsset 及其 Resource 引用、其他 thread 和用户级工作记忆继续保留。

会话管理在原开发分支编号为 0039，合并后使用测试环境已有的 0038。隔离 PostgreSQL 实测升级和幂等重跑，核实聊天查询索引、public 业务外键数为零。使用真实 PostgreSQL、Redis、BullMQ 配合回环 Agent 与对象存储替身，覆盖改名后首发、跨账号请求、生成中删除、迟到的文字与步骤、PDF 回调、重复清理、已存资产保留和独占 Resource 回收。另用 Mastra 原生 handler 和 PG 适配器核实仅清除目标 thread 及消息，其他 thread 和用户记忆逐项一致。[聊天用例](../../tests/integration/chat.test.ts) · [记忆保留用例](../../tests/support/mastra-chat-history.mjs)

## 合入 test 的图谱迁移后

保留 `test@d034c39` 的 0001 至 0066，将未发布的聊天迁移顺延为 [0067 附件提问](../../migrations/0067_chat_attachment_questions.sql) 和 [0068 步骤快照](../../migrations/0068_chat_execution_steps.sql)。SQL 字节不变。已使用旧编号的环境保留原代码和迁移账本，不直接执行新链。
