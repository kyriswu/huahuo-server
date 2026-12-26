# 上传视频并转写

## 客户端调用

使用现有用户鉴权。上传支持含 AAC 音轨的 MP4 或 MOV，分别使用 `video/mp4` 和 `video/quicktime`。单文件同时受账户空间、配置的上传大小和提取程序 2 GiB 上限约束。

1. 调用 `POST /api/v1/media/upload-token` 申请上传凭证。按照返回的 `method`、`uploadUrl` 和 `headers` 直接上传视频。
2. 调用 `POST /api/v1/media/uploads/{uploadId}/complete`，取出 `data.resource.resourceId`。App 已有的上传服务在 `lib/core/uploads/cd_upload_service.dart` 实现这两步。
3. 调用 `POST /api/v1/video-transcriptions`，带 `Idempotency-Key`，提交以下 JSON。只需填写 `videoResourceId`，`title` 默认用源文件名，`folderId` 可选。
4. API 返回 HTTP 202 和 `data.contentAssetId`、`data.taskId`。前者贯穿整条流程，后者定位本次音轨提取任务。如果提交响应丢失，使用相同幂等键和请求体重试。
5. 通过 `GET /api/v1/content-assets/{contentAssetId}` 查看 `contentStatus` 和 `processing.stage`。阶段包括 `preparing_audio`、`transcribing`、`completed`、`failed`。可读取详情中的分段，或通过 `GET /api/v1/content-assets/{contentAssetId}/transcription/text` 取得全文。
6. 失败时读取 `processing.failedStage`、`errorCode` 和 `allowedActions`。返回 `retry` 时使用新的幂等键调用 `POST /api/v1/content-assets/{contentAssetId}/processing-runs`，发送 `{"action":"retry"}`。提取阶段从同一版本的源视频重新开始，转写阶段使用已登记的 WAV。

```json
{
  "videoResourceId": "11111111-2222-4333-8444-555555555555",
  "title": "周会录像"
}
```

## 后端与数据

API 将上传回执认领为用户的 Resource，在一个数据库事务内创建音频资产、视频引用、提取任务和 outbox 记录。只上传视频时，业务是否转写由调用方决定。

Worker 按对象键、版本和大小读取源视频。C/libav 子进程输出 16 kHz 单声道 PCM16 WAV。任务重投沿用其预分配的 UUID 对象键，Worker 核对已有文件身份后可继续。登记音频 Resource、占用空间、关联资产、记录转写任务或转写准入失败，与提取任务完成在同一事务提交。原视频引用为 `source-video`，WAV 引用为 `original`。未登记的输出由维护队列按任务和对象身份清理。

FunASR 继续使用已有的 multipart 提交、签名回调、补查、结果确认和落库流程。首次提交要求配置 OSS 和 FunASR；Worker 需要具备读取源版本、写入及回收派生对象的权限和本地临时空间。

## 本地验证与发布边界

- 2026-12-07 在 `liuyucheng` 工作区运行 `pnpm test`，1,335 项单元与契约测试通过。运行 `pnpm test:integration`，548 项通过，7 项依赖 Milvus 的检索测试按配置跳过。类型检查、ESLint 和构建通过。
- 上传、任务及结果回归位于 `tests/integration/funasr-workflow.test.ts`。使用隔离 PostgreSQL 和 Redis、真实 BullMQ、磁盘 OSS 替身及回环 HTTP FunASR 替身。提供方会逐字节校验提交的音频。默认集成测试使用转换替身，另一次本地 ARM64 联调以仓库内 C 源码编译的程序处理合成 MP4，并用该 WAV 跑通同一条链路。
- API 和 Worker 异常路径分别见 `tests/integration/video-transcription-api.test.ts` 和 `tests/integration/video-preparation.test.ts`。只读核对了 App 上传实现，本次开发范围为后端。
- 0018 在隔离库中从 0017 升级，重复迁移的新增项为零，逐角色检查授权和索引。原应用可继续读取旧资产。真实 OSS、模型识别质量和测试集群容量需要环境联调。

## 测试 ACK 的有序滚动交接

基准为测试环境上次成功的 `3a2a376`。已对该版本的 API、两个旧 Worker 与本次候选在隔离 PostgreSQL、Redis 和 BullMQ 上做跨版本交接。4 项定向用例验证了旧 API 创建的转写积压、新旧 API 交接时的迟到请求与幂等回放、新视频首次提交和提取失败后的手动重试。新 Worker 接手积压；旧 Worker 完全退出后才提交的新任务均由候选执行。OSS、音频转换和 FunASR 使用本地替身。

`compatibility.tasks` 的判断适用于现有测试 ACK 的发布顺序。受保护 main `92be6a1` 的控制器先更新 Worker，等待所有旧 Worker Pod 退出及新 digest 就绪，再依次更新 Scheduler、API 和 Admin。在 API 切换之前，旧 API 不会创建新类型的视频任务。控制器的 6 项测试通过，包括旧 Worker 仍存活时等待、退出码 124 时终止切换。回退到旧消费者之前必须先停新提交及提取重试，并排空存量视频任务。[受保护的发布控制器](https://github.com/kyriswu/huahuo-server/blob/92be6a133cc306d3a1e62f4f24922b8f0aa1fb18/deploy/k8s/verify-candidate.py#L454)

滚动更新前仍需在目标库核实迁移账本。如果 `0018` 待执行，应使用同一候选镜像的既有迁移 Job，复核运行角色权限后再继续正常发布。代码和交接演练的成功记录与集群发布回执分别保存。

## 2026-12-07 测试环境发布验收

`test` 提交 `73dc6ff321c4748ff0dc1db6f7fe4d9eef8846d1` 已通过 push CI。首次发布在 `migrate/db-preflight` 返回 `MIGRATIONS_PENDING`，当时四个角色仍使用上次成功版本。Node01 核实目标库为 17，待执行项只有 `[18]`。按名称提交的迁移 Job 使用已审的迁移程序，其回执为 `current=18`、`applied=[18]`。此前一次运维检查因缺少列举 Job 的权限，在创建迁移 Job 之前停止；确认未创建 Job 后，恢复过程沿用原有按名称访问权限和数据库迁移锁。[提交 CI](https://github.com/kyriswu/huahuo-server/actions/runs/47740833850) · [首次发布](https://github.com/kyriswu/huahuo-server/actions/runs/47741283718/attempts/1)

12 月 7 日北京时间 11:44，第二次发布返回 `deployed`。在 ACK 按名称回读确认 Worker、Scheduler、API 和 Admin 均为 1/1 Ready，实际镜像与成功记录一致。公网 `/health/live` 和 `/health/ready` 返回 200，匿名请求 `/api/v1/me/status` 返回 401。此次线上验收覆盖发布、健康及匿名鉴权，真实视频和 FunASR 推理留给业务联调。[正式发布回执](https://github.com/kyriswu/huahuo-server/actions/runs/47741283718/job/146381509699)

迁移使用的镜像摘要为 `sha256:ed73b65157fce0295ea4c89299128afcea0b60bd845111137886b70ffdace5d8`。发布流程从同一提交重新构建，最终部署摘要为 `sha256:c94077031cbc98febadfbbf9de72435644b0f149468048d1a6346e8be8eee7de`。已核对迁移 Pod 与当前 Worker Pod 的控制器归属和 ARM64 调度条件。现有运行时标识及可读取的仓库信息不足以证明这两次构建的 ARM64 镜像内容逐字节相同。
