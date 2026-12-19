# 指标字典

所有应用指标带 env、service、role。表中省略这些默认标签。Counter 用 rate/increase；耗时单位均为秒。直方图先合并各副本 bucket，再算分位数，不能平均 P95。无样本、零流量和 usage 未知不得显示成 100% 成功或零成本。

## HTTP 与依赖

| 指标 | 标签 | 口径 |
| --- | --- | --- |
| application_info | version, service_instance_id；Agent 另有 ttft=first_text | 值 1；确认身份与能力，不代表依赖健康 |
| http_requests_total | method, route, status, outcome, traffic | 完整响应一次；流式响应在完整结束后记录；排除健康与 metrics |
| http_request_duration_seconds | 同上 | 从入口开始至完整响应结束，包含 SSE 生命周期 |
| http_aborted_requests_total | method, route, traffic, reason | 未完整响应的连接；与完成数互斥 |
| http_aborted_request_duration_seconds | 同上 | 开始至异常关闭 |
| http_requests_in_flight | 无 | 当前活跃 HTTP/流连接，完整结束或中断后归还，排除健康与 metrics |
| http_client_requests_total | dependency, operation, method, status, outcome | 每次客户端请求尝试各一次，包含响应消费与协议/业务校验；独立重试各算一次；可能在发出前取消 |
| http_client_request_duration_seconds | 同上 | 包含完整响应消费、截止时间和取消 |

route 是匹配模板，未匹配/未知路径使用固定占位；不采集原始 URL。traffic 为 public/internal/admin/other，只表示该物理 HTTP 路由的性质。HTTP outcome 为 success(2xx 等)、redirect(3xx)、client_error(4xx)、server_error(5xx)，不能替代业务成功率。reason 为 client_abort、connection_error、response_incomplete。

出站 outcome 为 success、http_error、business_error、network_error、timeout、cancelled、response_error。拿到 2xx 后业务信封失败仍算 business_error；响应超限/非法等算 response_error；尚无响应头时 status=none。依赖故障比例排除主动 cancelled，不排除 timeout。Server 依赖枚举为 document_parser、embedding、rerank、processing_node、other；Agent 的 Server 客户端使用 huahuo-server 和受控 operation。非手写 SDK 调用不混入该指标。

HTTP 5xx 比例分母为已完成 HTTP；断流独立看。Agent 的 /agent 前缀在路由模板中规范化；按 service/role/traffic 区分入口与内部调用，避免全链路重复累计。

## Agent、模型与工具

| 指标 | 标签 | 口径 |
| --- | --- | --- |
| agent_runs_total | agent, outcome | 原生 AGENT_RUN 的终态；success/error/abort/limit/blocked；进程内有界去重 |
| agent_run_duration_seconds | agent, outcome | 进入终态的执行段耗时，恢复前的暂停时间不在内，不冒充跨恢复总墙钟耗时 |
| agent_run_segments_total | agent, outcome | 所有已结束原生执行段，包括终态；suspend/interrupted/unknown 不当作成功完成 |
| agent_run_segment_duration_seconds | agent, outcome | 对应执行段耗时，不含暂停等待 |
| agent_time_to_first_text_seconds | agent | 初始运行开始至首个非空 text-delta；包含工具/RAG等待，不是首个任意 SSE chunk，也不是客户端收到文本的时间 |
| model_requests_total | provider, model, outcome | 每个原生 MODEL_INFERENCE 各一次，不重复累计外层 generation/step；同 span 内 SDK HTTP 重试不额外计数 |
| model_request_duration_seconds | provider, model, outcome | 原生推理耗时，不混入工具或整段对话耗时 |
| model_tokens_total | provider, model, direction | 原生提供商已知 input/output usage，缺哪个方向就不补哪个方向 |
| model_usage_reports_total | provider, model, availability | 每次推理的 complete/partial/unknown；中断后合成零 usage 按 unknown |
| tool_calls_total | tool, outcome | 原生 TOOL_CALL/MCP_TOOL_CALL，分别统计成功、错误、中断等结果 |
| tool_call_duration_seconds | tool, outcome | 原生工具执行耗时 |

agent/provider/model/tool 均按启动时的已知定义归一，未知项 other。原生 outcome 为 success/error/abort/interrupted/suspend/limit/blocked/unknown；只有前述终态进入 agent_runs_total，不能将 runs 与 segments 相加。首文本只观测初始流式运行一次；非流式、无文本、恢复执行段不伪造样本。模型耗时与 token 数不等于账单，usage 完整率要与 token 面板一起看。Agent HTTP 完成与运行终态不互相推导。

## Server Task、RAG 与状态流

| 指标 | 标签 | 口径 |
| --- | --- | --- |
| task_processing_attempts_total | kind, result | finish/fail 事务成功提交后本次处理尝试的 success/failure；不等于唯一任务完成数 |
| task_recovery_failures_total | 无 | 单任务恢复失败次数，覆盖锁等待超时和任务状态异常。同一任务可能跨轮计数 |
| task_terminal_total | kind, state | 已提交的 succeeded/failed/cancelled 终态变更，各终态一次 |
| task_terminal_duration_seconds | kind, state | 数据库时钟计算任务创建至终态耗时，包含排队与重试 |
| task_pending | queue | 到期且可领取的普通任务和外部续跑，以及声纹、图谱的到期工作，不含正在占有有效执行权或未来重试的记录 |
| task_oldest_waiting_seconds | queue | 上述任务最早 available_at 至今的等待，图谱使用 graph_due_at。空队列为零 |
| task_backlog_observed_timestamp_seconds | queue | 最近一次成功数据库快照的 Unix 时间；没有成功快照时无序列 |
| task_outbox_due | 无 | 当前可领取的 Outbox 数量，包含已到期的待投递和租约过期的投递 |
| task_outbox_oldest_due_seconds | 无 | 最早可领取的 Outbox 等待时间。待投递从可执行时间计算，过期投递从租约到期计算。空队列为零 |
| task_outbox_dispatch_total | queue, result | 每次投递尝试记录 `success`、`publish_failed`、`confirm_failed` 或 `confirm_stale`。Redis 投递异常计入 `publish_failed`，PG 确认异常计入 `confirm_failed`，确认更新零行计入 `confirm_stale`。Worker 已领取或投递权已换手都可能导致迟到确认 |
| task_stage_duration_seconds | queue, stage | `outbox` 为到期至 Scheduler 领取，`redis_wait` 为首次入队至 BullMQ 开始处理，`execution` 为实际领取的 Worker 尝试及收尾 |
| task_worker_slots | queue, state | 各 Worker 上正在处理的 BullMQ 工作数 `active` 和已校验的并发配置 `capacity` |
| asset_graph_read_duration_seconds | view, outcome | 图谱概览和一跳的读请求耗时，包含准入等待与数据库连接等待 |
| asset_graph_connection_wait_seconds | view | 准入后取得 API 数据库连接的等待时间 |
| asset_graph_jobs_total / asset_graph_job_duration_seconds | outcome | 图谱处理尝试及耗时，按完成、空结果、退避、永久失败、来源过期、授权失效及租约结果分别统计 |
| rag_stage_duration_seconds | stage | auth/admission/pg_scope/index_ready/embedding/index_search/pg_hydrate/rerank/images 各实际阶段。并发或重复执行的步骤可能累计超过请求时长 |
| rag_operations_total | operation, outcome | 查询入口使用 `content_asset_query` 或 `file_query`，模型尝试使用 `embedding_attempt`，结果为 `success` 或 `failure`。文档查询覆盖文件及独立文本。 |
| rag_operation_duration_seconds | operation, outcome | 对应查询/嵌入尝试耗时；不能把查询和内部嵌入次数相加当作用户检索次数 |
| rag_fallbacks_total | reason | 每次查询发生 rerank 降级记一次；timeout/error/invalid_response |
| rag_query_limits_total | reason | 每个请求的同一类限制记一次，可同时记录不同限制。overload 为准入溢出，deadline 为检索截止，disconnect 为连接断开，origin_bytes 为正文或清单字节受限，images 为可选图片预览受限，recall_window 为达到候选窗口后可返回的结果仍少于请求数 |
| stream_sessions_total | kind, outcome | 状态流关闭一次；completed/client_abort/error/timeout/shutdown/backpressure/cancelled |
| stream_duration_seconds | kind, outcome | 状态流连接生命周期 |
| stream_first_event_seconds | kind | 第一条状态数据被传输层接收的等待；非客户端 ACK，不含心跳 |
| stream_events_total | kind | 流结束时汇总传输层已接收的数据事件数；不含心跳 |

Task 延后继续、回滚、未知外部结果不伪造处理完成；重试尝试可以先失败、最终成功。终态分布的时间窗不是同一批创建任务的成功率。kind/queue 为代码中的受控枚举。队列 Gauge 为共享 PG 快照，多 Scheduler 用 max；Counter 才按副本 sum(rate(...))。快照最多每 10 秒刷新，结合抓取周期存在正常延迟。

Outbox 的两项 Gauge 与任务积压共用同一快照，按环境和服务取 max。Worker 活跃执行槽按实例求和。图谱 `capacity` 是同环境的统一全局配置，按环境取 max；图谱到期待办快照最多读取 50,001 条。Redis 排队只统计首次消费且成功领取的任务，跨节点时钟倒序的样本跳过。声纹的 PostgreSQL 直领路径记录执行耗时。

资产任务按 `kind="kb.content-asset-index"`、`kind="kb.content-asset-cleanup"` 和 `kind="content-asset.tag-extract"` 查询。RAG 查询日志使用 `event="rag.query.finished"`，按 `sourceType` 区分资产和资料。资产列表入口加 `entry="content_asset_search"`，同样记录状态码、分阶段耗时、重排降级、已读回源字节和限制原因。日志中的 `recall` 记录索引范围、轮次、累计请求的候选位和停止原因。累计候选位包含扩窗请求的重复前缀。Prometheus 标签使用有限业务类型，资产 ID 不进入标签。

资产分块计划提交后记录 `event="rag.index.planned"`，其中 `chunkCount` 是总分块数，`reusedChunkCount` 是从已发布索引复用的分块数。恢复已有分块计划时沿用原先这条记录。用同一 `traceId` 查找 Worker 的 `event="http.client.completed"` 和 `dependency="embedding"`。其中 `inputChunkCount` 是该次百炼文档请求送出的分块数，重试各记一次。重试会强一致读取尚未在 PG 确认的点，已存在且归属吻合的点继续确认。

运维命令 `rag:consistency` 以 `runId` 关联 `rag.audit.page`、`rag.audit.source`、`rag.audit.backlog`、`rag.repair.review` 和 `rag.repair.finished` 的本次观察。分页报告含目标、扫描数量及逐页异常，不能把不同续跑或重复观察直接当成错误率。查特定构建用单来源状态和修复预演。查队列延迟用 `rag.audit.backlog` 中按任务类型的 `oldestAgeSeconds` 和 `oldestDueSeconds`。逐点 ID 仅用于操作报告，不进入指标标签。 [RAG 对账与恢复](../runbooks/milvus.md#rag-索引对账与单来源恢复)

stream kind 为 node_status/document_trial/state；HTTP 200 下的 document_trial failed/cancelled 仍按 error/cancelled 结束。状态流与 Agent 原生模型输出流是不同指标族，不拿状态首事件当 LLM 首文本。

既有 draining、in-flight 等生命周期 Gauge 保持原语义，未重新定义为用户数或任务积压。新增看板只引用实际产生的指标；后续新增业务指标需先定义事件边界、标签字典、失败分母和无数据含义。
