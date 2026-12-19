# P03 持久任务运行手册

P03 使用 `tasks`、`task_attempts`、`task_outbox`、`task_results` 和 `task_events` 保存普通任务的权威记录。Redis/BullMQ 的普通任务通知只携带 `taskId`。Scheduler 固定一个实例并负责 Outbox 投递。Worker 支持多副本，以 attempt、version 和 lease 校验执行权。

2026-11-18 本地候选：周期投递修复复用最近的 sent Outbox 行和 jobId；已有 waiting/active/delayed job 保留，completed/failed job 重新入队，丢失则重建。真实 retry/continuation 仍是新的业务投递意图。0016 仅禁用无业务动作的默认 maintenance-check-v1，不删除历史，也不影响 Worker 的临时上传清理或通用调度。见[写入优化验收](../acceptance/pg-row-growth-optimization-20261118.md)，未应用到实际环境。

本地完成迁移后启动：

```bash
BACKEND_IMAGE=huahuo-server:p03 docker compose --env-file .env up -d --no-deps --force-recreate migrate
docker compose --env-file .env wait migrate
BACKEND_IMAGE=huahuo-server:p03 docker compose --env-file .env up -d --no-build
```

标准队列为 `indexing`、`transcription`、`extraction`、`generation`、`maintenance`，默认单进程并发分别为 4、1、1、1、1。`WORKER_QUEUES` 限制 Worker 消费范围。声纹通过 PostgreSQL 专用领取，图谱使用持久事件和 Redis 周期唤醒。生产不启用 `ENABLE_DEMO_TASKS`。`POST /api/v1/tasks/demo` 只在开发/测试显式启用，用于验证真实 PG result，不代表 AI/ASR 成功。

Scheduler 通过 `tasks/publisher.ts` 发布队列任务。外部回执与父子任务的续跑资格由业务模块提供。默认禁用的旧维护检查已从应用轮询和消费中退役，链接健康与聊天和临时文件清理各自运行。Worker/Scheduler 的 Docker 健康检查在启动宽限期内每5秒运行，稳定后每30秒运行，仍检查完整的 `/health/ready`。连续4次失败才标记不健康，通常需约90—120秒再加探针耗时，恢复最多等待一个30秒探测间隔；这不改变1秒任务扫描、租约续期、补投或退出预算。API/Admin仍每5秒检查。`start_interval` 需要 Docker Engine ≥25、Compose ≥2.20.2；实际资源对比与验证边界见[空闲资源优化验收](../acceptance/background-idle-resources.md)。

每轮Scheduler清理/扫描/派单共用一份运行配置快照，配置变化从下一轮生效；读取失败时停止本轮并按原间隔重试，不退回默认策略继续派单。新任务在INSERT时保存执行次数上限，`enqueueIntent`仅写Outbox，补投不改写旧任务上限。配置语义与开销见[运行配置](runtime-configuration.md)，本轮验证见[Scheduler配置验收](../acceptance/scheduler-runtime-configuration.md)。

用户任务接口：

- `GET /api/v1/tasks/{taskId}`、`GET /api/v1/tasks/running`
- `GET /api/v1/tasks/{taskId}/events?afterSequence=0&limit=100`
- `GET /api/v1/tasks/{taskId}/result`
- `POST /api/v1/tasks/{taskId}/cancel`
- `POST /api/v1/tasks/{taskId}/retry`（仅无外部提交、可重试失败）

所有写操作使用幂等键；用户范围由 Bearer session 派生，不能通过 body 或 header 指定 userId。`regenerate` 在 P09 业务策略接入前明确返回 `REGENERATION_NOT_AVAILABLE`。

任务与其他 API 共用 `src/lib/idempotency.ts` / `api_idempotency`，不再单独保存任务请求幂等表。响应使用既有用户或管理员服务端密钥加密，默认有效期 24 小时；过期 key 返回 `IDEMPOTENCY_KEY_EXPIRED`，请求内容冲突返回 `IDEMPOTENCY_CONFLICT`。认证和资源权限验证仍先于重放；过期记录尚无自动物理回收任务。

恢复规则：Worker 租约过期后 Scheduler 将本地任务重新排队；有 `external_state=unknown/submitted` 的任务只进入 `reconciling`，不自动重新调用外部服务。Redis 重启或 job 丢失由 PG 中 pending/sent 时间窗对账补投。旧 attempt 的完成写入若 version、owner、lease 或本地执行权校验失败会被拒绝。一次心跳失权后，Worker 立即停止该 Attempt 的续租，等待数据库恢复路径接管。

任务终态统一由`tasks/lifecycle.ts`更新状态、版本、租约与事件；该模块不包含计价或扣费规则。Worker在获得行锁后以数据库实时时钟检查租约，过期续租、迟到结果与外部提交意图均被拒绝。Scheduler 每轮最多恢复 50 条，逐任务使用短事务提交。遇到已锁定的任务使用 `SKIP LOCKED` 跳过。发生可单独处理的恢复异常时，原任务状态保留，后续恢复和 Outbox 补投继续。扫描游标仅在内存中优化轮转，重启后从数据库重新扫描，不承担持久状态。

补投与过期恢复分别按稳定键翻页，每页最多 50 条。补投在锁定任务后批量复查最新通知，历史通知被锁住时跳过，后续扫描重试。领取从已到期投递按任务主键读取队列，补投资格扫描按任务 ID 查通知历史，使用现有索引。派单遇到某条队列发布失败时，本轮暂停该队列并继续其他队列。每轮每条故障队列最多试探一次，正常队列继续使用有界的派单预算。Redis 首次连接尚未就绪时生产者直接返回可恢复错误，后续轮次重新核验持久投递。

链接健康和图谱每 10 秒核查周期注册与下一条工作项。图谱同时核查全局并发 2，启用图谱的 Worker 和 Scheduler 分别以最近 25 秒的周期核查结果参与就绪判断。图谱排空停止领取、保留已有执行，并在关闭时使用已有进程退出预算。图谱业务数据和事件完成在同一事务校验租约后提交。

积压告警使用到期时间。已投未领、到期续跑、声纹和图谱使用各自持久记录统计。可在授权的只读数据库连接执行 `scripts/queue-reconciliation.sql`，返回终态与尝试、结果、孤立开放投递、预留归属、积分批次、月汇总和积压数量。SQL 使用只读可重复读事务并在结束回滚，默认单语句上限 5 秒。历史异常需要结合对应任务和外部回执调查。

恢复拿到任务行锁后，后续每次加锁的等待上限为 50 毫秒，只在该任务的事务内生效。超时会回滚本次恢复，记录 `TASK_RECOVERY_LOCK_TIMEOUT`，同一轮继续处理其他任务并派单。该任务在后续扫描中重试。领域一致性错误与锁等待超时都记录任务 ID 和错误码，并计入 `task_recovery_failures_total`。数据库连接故障和其他未识别的数据库异常仍会使本轮报错。

额度预留：本地任务确定失败或取消时，与任务终态同事务释放，重复恢复不重复归还。重复取消保留同一次已受理的状态转换。结算核对任务和用户归属、预留批次与合计，使用 UTC 结算月写入用量汇总。跨月缺少汇总行时补建该行，积分发放仍由准入处理。自动重试保留原预留；手动重试在重新预留成功后才排队。通用到期清扫只处理无任务归属的预留，在行锁内重新核验并统计本次释放数。外部结果未知继续保留预留，不能仅按超时释放；解析服务确认取消后才结束预留。Admin保持财务只读，有预留任务的手动重试须经具备计费准入能力的用户API，详情见[验收与权限迁移](../acceptance/task-reservation-recovery.md)。

`pnpm verify` 使用独立临时依赖运行本地验收，`pnpm app:reference:diff` 只读比较 App 参照。需要验证专用 Compose 测试栈时可运行下面两个诊断。测试栈的 API 使用云 PG 时，诊断会拒绝执行。

```bash
pnpm test:e2e
pnpm test:container-isolation
```

P03 未接入真实 AI、ASR、支付、通知或 Agent Run SSE；App 的 Agent Run 事件端点留 P08，定位 AI 结果留 P09。未运行 Flutter/Dart 或真机联调。
