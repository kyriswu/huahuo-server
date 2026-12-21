# 通用上传 SDK 与 Server 第一、二阶段优化验收（2026-12-21）

## 范围

Server 基于 `origin/test` 的 `d8efb46`，工作分支为 `codex/upload-reliability`。
App 基于 `origin/develop` 的 `b0403de`，工作分支为 `release/upload-reliability`。
核对了 App 的通用 SDK 及首页照片、音视频、文件、写作附件、聊天附件、录音卡和声纹录入调用方。

保留 Redis 临时回执、OSS 单分片直传、业务认领和既有清理机制。保留期从首次申请起计算 24 小时，沿用原用户、绑定、对象版本、文件大小和类型校验。本轮没有迁移、数据库新表、文件代理或供应商配置变更。

## 行为

| 场景 | 处理 |
| --- | --- |
| PUT 成功但响应丢失 | 恢复查询由 Server 使用 ListParts 核对有效分片。完整分片直接进入完成确认。首次 Complete 已发出时也通过 HEAD 核对对象。 |
| PUT 中断 | 明确没有完整分片才能刷新同一回执的签名并上传原文件。未知结果保留原回执并返回可重试错误。 |
| 完成确认丢失 | 原 uploadId、确认幂等键反复确认。业务认领与正式容量记录仍在原事务中。 |
| 多文件上传 | App 默认共享两个并发名额；批次内并行且保留选择顺序。普通任务最多自动重试两次，等待时让出名额，录音卡沿用其已持久化的队列。 |
| 页面切换、保存失败 | 首页媒体及文件保留可重试的本地输入和业务操作，提供重试/放弃入口。聊天重试使用当前任务进度，已完成但未提交的附件移除时调用取消，提交结果未知时保留回执。 |
| 会话结束、文件变化 | 停止旧账号活动任务、等待队列及退避；本地文件流读取前后核对大小和修改时间。 |
| 聊天图片校验 | 在短查询事务外并行读取最多 9 份图片的 12 字节文件头，共用 5 秒截止时间。实际认领事务重新核对归属、原件身份、版本、大小及 MIME。 |
| 对象读取取消 | 固定版本 ali-oss 6.x 的 urllib 2.x 请求将 AbortSignal 传入实际 HTTP 请求，兼顾响应头等待和已返回正文的关闭。 |
| 诊断 | App 的 `huahuo.upload` 本地日志记录各阶段时间、结果和错误码，以及 PUT 交给传输层的字节数与重传重叠量。 |

`GET /api/v1/media/uploads/{uploadId}` 原响应结构保留，`receivedBytes` 可返回已核对的完整分片大小。未初始化或 OSS 明确无完整分片的有效 initiated 回执返回 0。上传控制错误细化为 `UPLOAD_BUSY`、`UPLOAD_PART_MISSING`（409，retryable=true）、`UPLOAD_CONFIRMATION_UNAVAILABLE`（503）及明确失效时的 `UPLOAD_TOKEN_EXPIRED`（410）。录音卡入库时的 `UPLOAD_NOT_READY`（409）标记可重试。图片在校验与认领间发生变化时返回 `CHAT_ATTACHMENT_ORIGINAL_CHANGED`（409，retryable=true）。

Server 路由、响应 Schema 和 ResourceClaims 权限校验沿用既有入口。CodeGraph 在当前工作树首次编辑前核对入口与下游，修改后同步索引并复查 `registerStorageRoutes`、`StorageService.recover`、`StorageService.complete`、`ChatAgentTurns.submit`、`ChatAttachments.checkImage`、`AliyunOssStorageAdapter.read`。

## 验收证据

- Server `pnpm typecheck`、`pnpm lint`、`pnpm build` 通过。单元/契约测试 133 个文件、1866 项全部通过，含真实本机 HTTP 的 OSS SDK 中止测试。
- App `fvm flutter analyze --no-pub` 通过。全量 `fvm flutter test --no-pub` 1424 项通过，含共享并发、退避、Retry-After、PUT 回执丢失、恢复结果未知、账号结束、文件变化、聊天进度、未提交取消、离开文件预览后重试和业务幂等键保留。最终首页提示和预览入口调整后重新静态分析并通过 224 项相关测试。
- 隔离 PostgreSQL/Redis 实际依赖与本地 OSS 替身的上传、临时回执和聊天集成 72 项通过。扩大范围后，`remaining` 组通过 587 项，`workflows` 组通过 305 项；两个同时执行的组各有一项数据库连接/用例超时失败（分别为任务重复投递及冷启动 100 文档突发）。两个用例在同样的隔离依赖中串行重跑均通过。FunASR 上传视频及聊天音视频附件相关 4 项通过。扩大验证累计 898 个不同集成用例通过，两个大组的 28 项环境相关用例按测试自身条件跳过，FunASR 其余 62 项未纳入定向验证。测试容器及凭据由 runner 清理。
- Apifox 花火AI 项目（8965877）唯一活动 main 分支（8771298）已有上传申请、完成、恢复、聊天附件准备和录音卡入库共 5 个接口条目已回读核对。取消上传与聊天附件提交的现有条目未找到，完整路径分别为 `POST /api/v1/media/uploads/{uploadId}/cancel` 与 `POST /agent/api/chat/agent-turns/submit`。保留原方法、路径、鉴权及既有示例内容。

对象存储与其他外部供应商使用本机替身。没有实际设备/真实 OSS 联调或生产性能压测，本轮只能证明上述故障场景的行为及本地资源释放。第三阶段的通用跨进程恢复、多分片断点续传和系统后台上传留待后续。
