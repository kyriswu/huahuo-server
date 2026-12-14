# Worker 与 Scheduler 重构验收

以 `test` 的 `c8d327ad1160be45d8d6e44c41f6760d141a15ad` 为代码基线。执行标准见 [Worker 与 Scheduler 重构方案](../worker-scheduler-refactoring-plan.md)。原始方案 SHA-256 为 `8c846b128162c6b95279f7e3cfefc19d21732c2428d428ea0d3b0f16eb546652`。

## Phase 0 · 基线

test 实际为 1 个 Worker 和 1 个 Scheduler，分别使用 RollingUpdate 与 Recreate。Worker 内容/AI/商业/维护并发为 6/1/1/1。Worker digest 为 `sha256:6a596486932c1f22ef52538f5683830764a54e491ece980ffab9fe0eeeca41e9`，Scheduler digest 为 `sha256:96490eed5f0e0472b8a6251a21663dd316fdc9727ccd47db3c866f6e75264abe`。实际依赖为 Node 26.12.1、PostgreSQL 18.6、Redis 7.4.12、BullMQ 6.3.12。共享 test 只读核对运行配置、实际镜像与已有记录。 [test 发布回执](https://github.com/kyriswu/huahuo-server/actions/runs/49322145245)

| 入口 | 普通任务通用职责 | 当前耦合与要保留的业务语义 |
|---|---|---|
| `createTaskWorkers` / `TaskWorkers` | BullMQ 消费、每队列并发、执行配置快照、心跳、暂停与退出 | 队列回调每次创建 TaskEngine、BillingService 和 StorageJobs。语音声纹另有 PG 领取与限流。音频中转、链接健康检查、聊天与临时文件回收有各自入口 |
| `TaskEngine.claim/execute/finish` | 领取时锁定可执行任务，校验 owner/version/attempt/lease，记录尝试、结果和事件 | 领取内包含 ASR、解析、节点、链接子任务及声纹判断。执行分派与具体任务类型耦合。部分执行器返回摘要和事务内更新，另一些已经负责完成、等待或失败。过期写入必须继续被拒绝 |
| `TaskScheduler.tick` / `recoverOne` / `repairDeliveries` | 到期投递、Outbox 代次确认、过期租约接手、有界补投 | 解析提供者前缀、节点启动、FunASR 和链接子任务决定哪些任务能续跑。业务异常处理还涉及洞察、声纹与计费。补投重用已确认的 Outbox 记录，回执未知的任务需要按原请求标识追踪 |
| 公开调用方 | 提交原有任务，按原 ID 读取任务和结果 | 检查 App 本地提交 `f8827d47d9421d5a73ef76a10690e9fbce4c07bf` 中资产仓库的洞察状态解析与详情页的完成/失败消费。P03 Task API 的当前契约另用实际 HTTP 集成验证 |

读取 CodeGraph 的 `createTaskWorkers`、`TaskScheduler` 和 `TaskEngine` 调用图后对照本工作树的 SQL 和执行器。Phase 0 生产代码增删均为 0。

### 普通任务性能样本

隔离 Colima VM，2 vCPU、约 2 GiB RAM。Node 26.11.0、PostgreSQL 17.9、Redis 7.4.8。固定 1 Worker、1 Scheduler、内容并发 2，按真实受理路径提交 48 条等长 `demo.digest`，同一批进入 Outbox，全部由实际 BullMQ Worker 完成。逐条核对摘要和唯一初次尝试，并以用户侧结果读回首条。查询计数覆盖 Worker 的 claim/execute 与事务语句。写入次数是含 DML 的驱动调用，单条 CTE 中多个写入计一次往返。等待阶段取应用指标均值。RSS 与 CPU 是测试 Node 进程观测。

| 两轮连续独立运行 | 首轮 | 次轮 |
|---|---:|---:|
| Worker 查询 / 写入调用 / 事务每任务 | 18 / 9 / 2 | 18 / 9 / 2 |
| 执行引擎实例 | 48 | 48 |
| 完成 48 项的时间 | 201 ms | 202 ms |
| 完成速率 | 239 项/秒 | 238 项/秒 |
| Scheduler 等待均值 | 201.581 ms | 164.897 ms |
| Redis 等待均值 | 30.125 ms | 28.354 ms |
| Worker 执行均值 | 3.487 ms | 3.343 ms |
| Worker PG 连接峰值 | 2 | 2 |
| 进程 CPU / RSS 增量 | 82 ms / 1,056 KiB | 83 ms / 1,248 KiB |

候选版锁定同一任务样本和资源。同样要求 48/48 正确、每任务最多 18 次查询、9 次含 DML 的调用、2 个事务。单进程复用后每 Worker 只创建一个执行引擎。两轮低噪声对照完成速率以基线均值的 85% 为门槛。RAG 实验沿用方案中 4 槽已通过的负载及 1% 错误率、HTTP P95 500 ms、发布 P95 5 秒的门槛。6 槽共享 test 的旧混合异常仅用于观察，后续用独立环境测代码差异。

### 真实依赖基线与后续缺口

最新代码在隔离 PG/Redis 的 rest 组为 717 项通过、17 项按夹具跳过。加入测量用例后为 718 项通过。覆盖普通任务、重复投递、失租, 回执未知和原结果读回。与另一轮并行运行的 FunASR 组为 41 项通过、2 项失败，失败集中在 ACS 转 ACK 的时间敏感场景，串行复核单列。

test 中维护窗口表共 0 条，未结束的 `maintenance.check` 共 0 个，唯一默认计划为禁用。仍需在 Phase 3 确认无消费方并验证最小删表迁移，才能决定移除。链接健康、临时资源与聊天回收独立运行。

T01/T02 需两版的真实进程交接；T03 需三 Worker 实际领取与缩容记录；T04 需隔离进程 SIGKILL。阶段基线已有的 T07/T08/T09 对应 [任务集成](../../tests/integration/tasks.test.ts)、[Outbox 修复](../../tests/integration/task-delivery-repair.test.ts)、[ASR 工作流](../../tests/integration/funasr-workflow.test.ts) 和 [索引回执](../../tests/integration/knowledge-base.test.ts)。这些用例在候选阶段复跑。T05/T06 由环境范围决定，T10 可选。

## Phase 1 · 启动时绑定执行器

`TaskEngine.execute` 现在按装配提供的绑定查到执行器。执行器返回摘要时，由通用引擎提交并应用事务内更新。执行器直接返回布尔值时，沿用该执行器已经负责的提交、续跑或失败。已知执行器缺失的业务错误码和未知类型的 `TASK_KIND_UNSUPPORTED` 均已保留。生产业务受理、API、队列载荷、公开状态及结果结构均沿用原契约。

新测试类型 `fixture.normalize-note` 的受理在同一事务写入输入、任务、事件和 Outbox。在测试 Worker 装配中仅绑定一次。普通 Scheduler 和 BullMQ 完成首试成功与暂时失败后重试成功。另发一条不同 Redis job ID 的重复通知，结果表依旧每任务一条，重试事件依序为 queued、running、retry_scheduled、running、succeeded。该类型仅出现在 [接入验证](../../tests/integration/worker-task-binding.test.ts)。

类型、Lint 和任务观测单元测试 16 项通过。隔离真实 PG/Redis 的任务、计费、投递、监控与接入专项共 59 项通过。Phase 0 的 FunASR 组按本机串行重跑后 43/43 通过。本阶段生产代码增 122 行、删 94 行，执行分派的业务判断从 TaskEngine 移到启动时的绑定表。领取、回执和结果锁仍沿用原路径，下一阶段处理其中的特殊业务判断。

## Phase 2 · 领取、补投和过期恢复

普通待执行条件由领取和补投共用。两者分别保留本地 Worker 能力与租约检查、投递年龄与锁后重检。按既有事务执行领取、Outbox 消费、尝试记录和结果提交。解析厂商回执、链接子任务、节点启动和 FunASR 续跑条件归各业务定义，声纹容量、退避和失败回调也由各自执行器处理。Scheduler 继续在 PG 中限定候选数量。一轮普通领取、补投或恢复的 SQL 往返均未增加。节点任务事件通道保持现有订阅契约。

同一测试专用任务在一次 Redis 通知丢失后复用原 Outbox ID，第一次执行失租后由新所有者在第 2 次尝试完成。核对废弃尝试、首次成功、失败后重试、重复通知和用户读回。

10 个隔离 PG/Redis 套件共 224 项通过，9 项按依赖条件跳过。覆盖原有解析、声纹、链接子任务、知识库、计费及投递恢复。此前两轮分别发现测试夹具误用非 UUID 的 owner，以及一次链接子任务领取为空。修正 owner，给链接子任务用例补充领取失败诊断，最终全套重跑通过。类型、Lint、CodeGraph 调用方复查通过。生产代码增 471 行、删 244 行，其中包含从通用引擎移出的声纹领取与完成 SQL，以及各外部续跑规则。

## Phase 3 · 单实例依赖复用与维护路径减法

Worker 启动时构造一个 TaskEngine、一个 BillingService、一个对象存储客户端以及一个临时上传 Redis 客户端。BullMQ 任务和声纹专用领取共享引擎，尝试、租约心跳、停止信号、追踪和配置快照仍以每次执行为单位。通用 Worker 接收装配后的处理函数，音视频预处理、链接探针、聊天和文件清理的具体执行由应用装配。Scheduler 的聊天回收唤醒由聊天模块提供。业务队列名、消费配置、计费和读取契约沿用现有入口。

共享 test 的唯一默认维护计划为禁用，无窗口和任务，且候选以外的实际旧 Scheduler 在每轮仍查表。候选移除了该无效查询、专用任务生成器和执行器，每轮少一个只读事务。受保护发布手册要求仍在使用表的旧实例先退出，因此本次不提交删表迁移。链接探针、聊天回收、上传回收和节点管理继续用现有路径。两次注册链接探针确认共享原有 Redis 定时任务。

类型、Lint、CodeGraph 和隔离 PG/Redis 共 80 项测试通过。两名用户同一 Worker 上并发执行，运行中配置从 2 槽降到 1 槽再恢复，已执行任务各自保留旧快照，新任务读取新快照。一个用户的取消停止其执行权、释放额度且无结果，另一用户正常完成且独立扣费，跨用户读取返回 404。48 项普通任务测得 18 次查询、9 次含 DML 调用、2 个事务，实际创建引擎从 48 个降到 1 个；该轮完成用时 220 ms。生产代码增 227 行、删 176 行，主要为将业务组装和独立维护通道从通用消费循环移出。

## Phase 4 · 迟到确认的指标语义

原 `confirm_failed` 同时覆盖 PG 确认真正抛错和条件更新影响零行。现在零行记为 `confirm_stale`，Redis 写入异常仍为 `publish_failed`，PG 确认异常仍为 `confirm_failed`。沿用一次确认更新，没有新查询、重试或业务状态。扫描现有指标消费者未找到只支持旧枚举的规则。

隔离环境让 Worker 在 Scheduler 确认前领取并提交，原投递为 superseded，任务成功，迟到确认不会覆盖结果。另验证实际 Redis 发布失败、PG 确认失败、可继续处理下一条投递，以及已知的重试竞争。类型、Lint 与 31 项专项通过。
