# FunASR 算力适配器

测试环境的转写使用 Fun-ASR-Nano-2512。Worker 为首次执行的转写任务扩容时先并行申请已配置的单卡 BestEffort 候选，再用同一名单申请默认型。两批都没有可用 GPU 时，可按配置启动 ACS CPU 或回退到现有 ACK 集群的 `funasr-cpu`。ACK CPU 转写使用 FunASR 专用池 `nodepool-funasr-elastic`。各路使用同一版本的 Nano。新环境默认关闭异步转写。

## 管理后台的 ASR 状态和调度

在「运行配置 → 处理节点」查看 ACS GPU 和 ACK CPU。超级管理员选中策略后需要点击「保存策略」。普通管理员可查看当前策略与运行状态。

| 新任务调度 | 行为 |
| --- | --- |
| GPU 优先 | 默认策略。扩容先申请 ACS GPU，无法取得时按配置回退到 CPU。已有空闲 CPU 也能接单。 |
| 仅用 ACK CPU | 新转写任务跳过 GPU 申请，直接排入 FunASR 专用 ACK CPU 池。 |

`PUT /admin/api/v1/configuration/asr` 通过现有配置版本、CSRF、超级管理员校验和审计保存 `asr.computePolicy`。仅当 Worker 近期上报了 ACS 和 ACK 两种算力配置时才允许切换。默认值 `gpu-first` 不写入旧配置记录。选择 `ack-cpu` 后，转写任务在创建时把策略保存在原有任务输入中。已有排队任务、已选定的算力、重试和回调沿用原路径。链接和视频按各自的转写子任务创建时点确定策略。切换不触发扩容或抢占，空闲资源继续按原时限回收。

Admin 每 5 秒读取 `GET /admin/api/v1/asr/compute-status`。Worker 在原有回收循环中上报两份独立的 Redis 快照，有效期 60 秒。原 `snapshot` 保留 ACK 节点池、区域、实际和期望节点数、排队及在途数、服务就绪后的并发上限。可选的 `gpu` 显示 ACS 命名空间、候选型号、每批等待和启动时限、空闲回收时间，以及已分配任务的状态。候选型号只表示调度范围。

ACS 状态取自 Worker 持久化的分配和任务记录。待派发的任务计入等待数，绑定服务后计入在途数，包括提交、推理和等待结果确认。已落库的签名回调不再占用 ACS 名额。ACK 接管的任务单独统计。没有任务时区分待命、空闲待回收和回收中。打开页面只读快照，不请求集群资源。状态过期或校验异常时禁止保存策略。监控上报失败不改变任务执行。

首次引入 `asr.computePolicy` 时，按 Worker、Scheduler、API、Admin 的顺序更新所有运行配置读取方。已支持此键的环境按本次发布清单选择角色。若需恢复不认识此键的旧版 Server，先切回 GPU 优先，确认已移除非默认键，等待所有指定仅用 CPU 的任务结束。保留现有 Nano 双镜像与 ACK 节点池。

## 测试环境 ACK CPU 按任务启停

业务 API 在一笔事务里保存音频资产、原始 Resource、转写任务和 Outbox，继续异步返回。未分配 CPU 提交名额时，任务查询显示 `queued`。资产列表与详情继续通过 `contentStatus` 显示转写进度。运行在常驻节点上的 Worker 接到转写任务后立即尝试协调，定期从 PostgreSQL 补查任务和节点池。多个 Worker 共用同一节点池锁及在途配额。 FunASR 与 Docling 共用 ACK 协调器，每 1 秒检查 PostgreSQL 中的需求；仅在已确认节点数和期望数均为零、没有任务及未完成的伸缩操作、且共享 ACS 池也已待命时，每 30 秒重新读取云节点池。GPU 等待、运行和释放期间仍持续按 1 秒检查 ACK，以便及时发现其他可用槽位。新任务、未结算操作或就绪中的节点池在下一轮立即检查云状态。管理后台保留上一次真实观测时间，手工伸缩的空闲状态变化通常在 30 秒内发现。

开启时先确认节点池和 FunASR 的部署符合以下条件。

- 使用专用、非默认的 ACK 手工伸缩节点池，节点为按量 `PostPaid`，关闭集群自动伸缩和抢占配置。配置的节点池由花火控制在 `0` 或 `1`。Worker、API、Scheduler 和 Redis 等业务依赖运行在常驻容量上。 [ACK 手工伸缩](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/developer-reference/scale-a-node-pool-1)
- 测试节点池 `nodepool-funasr-elastic` 使用 Nano 的 Linux AMD64 CPU 镜像。[Deployment 和 ClusterIP Service](../../deploy/k8s/funasr-cpu.yaml) 在部署时需固定与 GPU 同版的 Nano CPU 镜像摘要，使用单副本、单服务进程和 `Recreate`。将 `alibabacloud.com/nodepool-id` 填为与 `FUNASR_ACK_NODE_POOL_ID` 相同的测试节点池 ID。清单同时要求 `kubernetes.io/arch=amd64`。节点池需设置 `huahuo.io/compute=funasr-cpu:NoSchedule` 污点，清单已设置相应容忍。该清单独立于 Server 五角色发布。 [AMD64 发布记录](https://github.com/kyriswu/huahuo-funasr/actions/runs/46444672520/job/141939206688) · [ACK 调度到指定节点池](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/user-guide/schedule-an-application-pod-to-a-specific-node-pool)
- 在启动节点前核对 Pod 的 ACR 拉取身份能访问 `huahuo/huahuo-funasr` 仓库。现有 `sa-huahuo-server` 的免密拉取在本次试跑返回 `insufficient_scope`。正式接入时使用已获该仓库拉取权限的身份或给 Deployment 引用对应的 `imagePullSecrets`。临时试跑凭据由 Job 单独引用并在清理时删除。
- Worker 复用 `ALIYUN_RAM_ACCESS_KEY_ID`、`ALIYUN_RAM_ACCESS_KEY_SECRET` 及可选 `ALIYUN_RAM_SECURITY_TOKEN`。RAM 权限包含测试集群的 `cs:DescribeClusterNodePoolDetail` 和 `cs:ModifyClusterNodePool`。FunASR 使用可达的私网回调 origin，并配置相同的 `CALLBACK_SECRET` 和允许的回调 origin。使用集群内 API Service 时，先核对测试集群 NetworkPolicy 对该 FunASR Pod 的回调授权。切换算力来源或节点池前，先完成旧 Worker 的在途任务和回收。 [ACK 节点池接口](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-modifyclusternodepool)

以下为 FunASR 的 ACK 配置示例。`FUNASR_ACK_NODE_POOL_ID` 填写 FunASR 专用池的 ID，与 Docling 的基础池和弹性池各自独立。 [节点池部署配置](../../deploy/k8s/README.md#测试-cpu-节点池)

分别按 `deploy/k8s/config/api.env.example` 和 `worker.env.example` 放入对应的私有运行配置。Compose 沿用这些键，两个 origin 按实际私网互访地址填写。

```dotenv
APP_ENV=test
FUNASR_COMPUTE_PROVIDER=ack-cpu
FUNASR_ACK_SCALING_ENABLED=true
FUNASR_ACK_REGION_ID=cn-beijing
FUNASR_ACK_ENDPOINT_MODE=vpc
FUNASR_ACK_CLUSTER_ID=c0123456789abcdef0123456789abcdef
FUNASR_ACK_NODE_POOL_ID=np0123456789abcdef0123456789abcdef
FUNASR_ACK_BASE_URL=http://funasr-cpu.ns-applications.svc.cluster.local:8000
FUNASR_IDLE_MS=
FUNASR_COMPUTE_STARTUP_TIMEOUT_SECONDS=600
FUNASR_ACK_SUBMISSION_CONCURRENCY=
FUNASR_COMPUTE_CALLBACK_ORIGIN=http://huahuo-api.ns-applications.svc.cluster.local:3000
FUNASR_CALLBACK_SECRET=<existing-funasr-callback-secret>
FUNASR_API_TOKEN=<existing-funasr-api-token>
```

测试 ACK 内的 Worker 使用 `FUNASR_ACK_ENDPOINT_MODE=vpc` 访问阿里云同地域 VPC 接入点。默认使用 `public`，适用于从 VPC 外调用的环境。 [ACK API 接入点](https://www.alibabacloud.com/help/zh/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-endpoint)

Docling 与 FunASR 共用 1 秒算力就绪轮询间隔，等待算力期间沿用持久化任务调度。Worker 在节点池达到 `1` 且 `/readyz` 返回 HTTP 200、`status: ready`、`device: cpu` 及正整数 `max_concurrency` 后才提交。各副本在同一个数据库锁内使用 Pod 容量分配名额。`FUNASR_ACK_SUBMISSION_CONCURRENCY` 留空即随 Pod 调整。填写时取 Pod 容量与配置值中的较小值。已有测试配置若曾固定为 `1`，希望使用全部 Pod 容量时移除该值。CPU 镜像默认每路使用四个线程，并按 Pod 可见 CPU 和内存自动决定路数。上传中、提交结果未知、推理中和待确认结果均占用名额。 [FunASR 接口契约](https://github.com/kyriswu/huahuo-funasr/blob/28a12d921d213060a91fc1e22dedc35f3f2ff7dc/README.md#同步转写与业务调度)

429 退避至少遵守 `Retry-After`。如果还没有提交结果未知的请求，确认被拒的任务退回业务队列。202 响应丢失时，向原服务用同一业务任务 ID 作为 `Idempotency-Key`、同一份原音频和提交前持久化的回调地址重放。任务完成确认前保留所关联的原始 Resource。FunASR 在 Deployment 中通过已有 Secret 读取分别对应 Worker 的 `FUNASR_API_TOKEN` 和 API Server 的 `FUNASR_CALLBACK_SECRET`，并把 Worker 的 `FUNASR_COMPUTE_CALLBACK_ORIGIN` 加入允许的回调来源。切换镜像前先完成旧 Pod 的任务和结果确认。CPU 镜像摘要通过 Deployment 配置，`FUNASR_COMPUTE_IMAGE` 继续供 ACS 使用。

FunASR 对成功和失败事件各尝试一次签名回调。Server 等远端任务 ID 落库后认领回调，提交结果事务后返回 `2xx`。早回调收到 `409` 或回调传输失败时，回调等待期结束后查询原任务。拉取到结果先使用同一幂等流程落库，再 POST ACK。已落库的回调结果也允许幂等 ACK 确认，覆盖回调 `2xx` 响应丢失。查询的 `409` 继续退避，FunASR 在 30 秒未收到 ACK 后可重新交付同一事件。`410` 会在任务锁内重读本地记录，缺少事件时将任务标记为 `FUNASR_DELIVERY_RECONCILIATION_REQUIRED` 供对账。已就绪的单实例明确报告 `404` 任务丢失时，Worker 从原始 Resource 重新排队获取当前容量，沿用业务任务 ID 并轮换回调地址。 [查询与确认契约](https://github.com/kyriswu/huahuo-funasr/blob/28a12d921d213060a91fc1e22dedc35f3f2ff7dc/README.md#按任务-id-查询并确认)

FunASR 池的空闲窗口从语音任务及待交付结果结算后开始，默认 5 分钟。缩容请求前重读队列，节点池确认到 `0` 后才重新扩容。扩缩容意图、ACK 受理状态和空闲起点均保存在数据库中。伸缩写请求配置 15 秒超时预算，超时后根据节点池实际状态继续协调。启动预算到期会记录告警，待处理任务继续保留。若已受理的变更长时间没有完成，日志会提示核查 ACK 的变更状态，Worker 等待节点池恢复到可确认的状态。

用 `funasr.ack.resize_requested`、`funasr.ack.resize_failed` 和 `funasr.ack.stopped` 核对专用池的伸缩和失败原因。`funasr.ack.stopped` 的 `runtimeMs` 包含冷启动、推理、空闲窗口和缩容确认。`funasr.ack.ready` 的 `startupMs` 记录服务启动时间，`funasr.ack.queue` 记录排队与在途数。

本地单元与契约测试通过 1267 项。上一轮隔离 PostgreSQL 17.9 和 Redis 7.4.8 集成通过 479 项、跳过 7 项，其中 FunASR 工作流 9 项。迁移演练从 `0001` 升到 `0008`，重复执行无待应用迁移，业务 Schema 物理外键为 0。

`nodepool-cpu` 的隔离 Job 在测试 ACK 实测了 AMD64 镜像。ACK 从提交扩容到回读 1 个节点处于 `active` 耗时约 30 秒，Kubernetes 拉取镜像约 50 秒，容器启动到模型就绪约 131 秒。该 Pod 的 `/readyz` 报告 `max_concurrency: 3`。两次使用同一段 3.715 秒公开音频。第一次校验签名回调并确认远端清理，第二次让回调返回 503，查询取回同一份事件、落盘后重复 ACK，两次在确认后查询都返回 410。回调接收端在 Pod 内回环运行。Server 业务 Worker、常驻部署的回调网络与实际账单另行验收。 [AMD64 镜像发布记录](https://github.com/kyriswu/huahuo-funasr/actions/runs/46444672520/job/141939206688)

隔离 Job、Pod 和临时拉取 Secret 已删除。实测的扩缩容写请求均返回 HTTP 202，从缩容受理到节点池恢复 `desired_size=0`、实际节点数 0、状态 `active` 约 60 秒。

### `nodepool-cpu` 冷启动与镜像缓存对照（2026-12-01）

两个冷启动试跑使用相同的 AMD64 镜像摘要和 `ecs.u1-c1m1.4xlarge` 节点规格，均从空节点池开始。单路冷启动结束后，在同一个节点重建 Job 以测量本机镜像命中。每个条件各测一次，音频均为镜像内 3.715 秒的公开样例。

| 测量项（秒） | `CPU_WORKERS=auto`（三路冷启动） | `CPU_WORKERS=1`（单路冷启动） | 单路，同节点镜像命中 |
| --- | ---: | ---: | ---: |
| 扩容请求到 ACK 回读 1 个节点 `active` | 30.69 | 32.55 | — |
| ACK 回读 `active` 到 Pod 调度 | 41.51 | 39.99 | — |
| 镜像拉取 | 46.93 | 52.17 | 本机命中 |
| Pod 调度到容器启动 | 52 | 59 | 1 |
| FunASR 进程启动到 `/readyz` | 134.64 | 50.05 | 49.05 |
| 扩容请求到 `/readyz` | 259.40 | 182.04 | — |
| 就绪后首条转写回调确认 | 1.53 | 1.02 | 1.03 |
| 就绪后同批三条音频全部确认 | 1.43 | 2.32 | 2.32 |

三次均通过签名回调、回调失败后查询落盘与重复 ACK、三任务按 `/readyz` 容量分配及逐条确认。三任务对照使用 Pod 内队列模拟同批到达，计时从同批开始到最后一次确认。该试跑的回调与查询在 Pod 内回环执行，长音频和业务 Worker 联调仍需独立验证。

同节点重跑的 kubelet 记录确认使用了本地镜像。临时拉取 Secret 创建前曾出现一次凭据错误，Pod 随后命中镜像并在调度后 1 秒启动。59 秒到 1 秒也包含 CNI 已热的差异，镜像拉取本身耗时 52 秒。`release` 节点从零扩容时会重新拉取。测试 ACK 和 containerd 版本符合 ACK ImageCache 的版本门槛，可用及已安装组件列表中均无所需的镜像缓存组件。测试阶段优先评估单路，按实际冷启动频率和时延目标复评是否引入独立镜像缓存。 [ACK ImageCache](https://help.aliyun.com/zh/ack/accelerating-pod-startup-by-using-image-caching-in-ack-clusters)

两次缩容受理后分别在 54.63 秒和 60.60 秒回读到实际及期望节点数均为 0，状态为 `active`。测试 Job、Pod、拉取 Secret 和临时访问文件均已清理。

## 固定 GPU 和 ACS 的调用与重试

### ACS CPU 与 GPU 按槽位派发

ACS Worker 通过 `FUNASR_COMPUTE_MAX_PODS` 启用按槽派发，可设为 1–5。它限制每个环境内由 ASR 申请的 ACS 分配总数，包含 CPU、GPU、申请中和回收中的分配。同一时间推进一轮申请。已配置的共享 ACK CPU 节点由原协调器管理。

每轮先并行申请 BestEffort GPU，再用同一名单申请 Default GPU。两批均失败且清理完成后，若配置了 `FUNASR_COMPUTE_CPU_IMAGE`，提交一台 4 vCPU、16 GiB 的通用型 ACS CPU Pod。同一个配置的下一轮从 BestEffort GPU 重新开始。各实例使用独立的 Job、Pod UID 与私网地址，确认 Nano 模型、运行设备和并发容量后参与派发。[ACS 算力类型与实例规格](https://help.aliyun.com/en/cs/user-guide/acs-pod-instance-overview)

自动任务共用原业务队列。按音频长度、实例类型和正在执行的任务估算完成时间，优先用已有空位。就绪 GPU 的型号、主机和推理参数与下表的实测组合一致时，按短音频或持续负载整卡吞吐的一半估算每路速度，并加 5 秒交付开销。普通任务优先使用预计更快的空位，恢复任务仍优先使用非抢占式空位。实际容量以服务报告为准。配置了 ACK CPU 时也可以使用它的就绪槽位。已配置 ACK 回退的环境，整轮 ACS 容量申请失败后按积压启动原 ACK 池。若配置了 ACS CPU，先尝试该候选，整轮失败后才进入 ACK 冷启动。等待 ACK 就绪的自动任务仍可使用之后恢复的 ACS 容量。显式选择「仅用 ACK CPU」的任务按创建时保存的策略运行。

PostgreSQL 在同一事务内占用槽位并登记原 Outbox。空闲待命的 ACS 调度每分钟查一次原待派索引，收到 Redis 提示则提前检查。明确拒单退回原队列并遵守退避。接单回执未知时固定原实例和提交键。确认原实例消失后，只恢复原来绑定到它的任务，最多重投一次。已取消任务直接收尾，已入库的结果继续交付。各 ACS 实例独立计算空闲时间并回收。超过算力等待期限仍未派发的任务退出队列并释放积分预留。

Worker 同一轮竞争 ACS 调度锁时，由取得锁的副本先派发，再协调 ACK CPU 池，其他竞争失败的副本跳过本轮 ACK 巡检。每轮合并读取所有就绪 ACS 实例的在途任务。开始巡检时队列为空则跳过三个优先级查询，准备回收空闲实例时重新检查。视频遇到 429 且之后等到算力超时时，只有本地已收尾、没有绑定地址和远端任务 ID 才恢复手动重试。

录音卡转写已经提交但没有终态回执时，API 核对本地任务和作业。任务为 `failed`、`external_state='none'`、作业已关闭且没有转写结果或正文写入，并有唯一可用原音时，允许手动重试。ACS、ACK 和固定服务共用这条规则。对这种已结案任务，签名回调同时匹配旧提交和已知远端任务号时，API 确认交付并丢弃迟到的结果。

历史任务不回填、不自动重投。刷新资产列表或详情，按 `processing.allowedActions` 展示操作。用户选择重新生成时用新幂等键提交 `action=retry`，请求重发沿用同一键。服务端在账号和资产锁内重新判断，复用原音与当前正文版本，已有新任务时返回其状态。旧任务保持终态，迟到回调不能覆盖新任务。

同一个 ACS 集群的 test 与生产各自配置命名空间、数据库、队列前缀、Kubernetes 身份及推理和回调密钥。发布前核对 Worker 到 Pod、Pod 到回调的路由以及候选 Job 的瞬时配额。首次开启 CPU 批次前先更新所有 Worker。切换 ACS API 地址或命名空间、回退旧 Worker 前，在原配置下排空在途任务和分配。

### 未启用按槽位派发时

用 `createFunAsrCompute(loadFunAsrComputeConfig())` 创建实例。调用方先持久化本轮算力申请的 `allocationId`，将同一批等待的转写任务绑定到这个 ID。每轮使用一个新 ID，同一轮投递或 Worker 重启时沿用原 ID。

1. 首个待转写请求经现有 Task、Outbox 和 BullMQ 入队。Worker 按当前算力申请的持久记录调用一次 `start(allocationId)`，提交第一批候选。同一 ID 防止重复创建，后续转写等待同一轮申请。
2. Scheduler 负责到期投递和补偿。Worker 调用 `status(allocationId)`，返回 `starting` 时由现有异步任务流程安排下一次检查。当前批候选全部终止，或达到当前批启动期限仍未选定胜者时，适配器在确认本批 Job 和 Pod 均已回收后提交下一批。候选的 Kubernetes 就绪探针每 1 秒调用 `/readyz`。候选须 Pod Ready 且 Worker 通过 Pod 私网 IP 访问 `/readyz` 确认模型为 `Fun-ASR-Nano-2512`，并发容量为正整数，设备与候选类型一致（`cuda:0` 或 `cpu`）。胜者写入 Kubernetes 后，适配器确认同批其余候选已回收，再返回 `ready` 和 `baseUrl`。
3. 转写任务持久化各自的 FunASR 远端任务 ID，并等待签名回调。仅在回调等待期限已过且本地没有终态时，才向提交任务的原实例查询兜底。等本轮没有待处理或在途转写，结果均已持久化并确认消费，再调用 `release(allocationId)`。返回 `releasing` 时继续用同一 ID 补偿释放，`released` 表示释放完成。固定 GPU 的释放只结束本轮借用。
4. 全部候选批次用完仍未就绪时，本轮失败。创建应答不明且无法通过同名 Job 找回时，本轮进入失败清理流程。失败或取消后调用 `release(allocationId)` 完成释放，已提交的 Job 另有运行期限和完成后 TTL。需要继续等待算力时，由上层任务按有上限的退避策略使用新 `allocationId` 重试。

启用后，创建符合条件的无正文音频资产会在同一事务登记任务与 Outbox。Worker 按需创建共享算力申请，后续任务复用同一轮。算力失效或被抢占时，尚未提交的任务可以换用新算力。已提交任务继续从原实例领取结果，固定 GPU 或 ACS 的远端任务丢失且本地没有回调结果时标记为失败，并保留原始 Resource。

P07 接入时验收录音资产的 [`contentStatus`](../content-assets.md#资产内容状态) 写回。对于尚无正文的录音资产，在创建转写任务的事务中将 `content_assets.processing_status` 写为 `processing`，排队、等待 GPU、转写、自动重试和需要的声纹匹配期间保持该值。发布时逐字稿和 `ready` 在同一事务保存。声纹匹配结束或达到 60 秒预算时可使用已有结果发布，转写最终失败且已无自动重试时写 `failed`。GPU 等待与转写进度由任务记录维护，摘要失败不影响已可读的正文。验收时通过资产列表和详情核对状态。

### 异步转写接口与长音频

按 `huahuo-funasr` 提交 `13ea25c` 的契约，Worker 将已认领的音频 Resource 流式提交到 `POST /v1/tasks`，每次都带由 Server 私网入口生成的 `callback_url`。Server 在提交前持久化关联标识，以便处理比 `202` 更早到达的回调。Worker 保存返回的 `task_id` 和所属实例，任务尚无终态时才进入 `waiting_external`，随后继续处理其他任务。旧同步接口保留兼容并已弃用。

Worker 提交时带 `include_token_timestamps=false`。支持该参数的 FunASR 保留 CTC 对齐和分段，只在输出时省去全文和每段的逐 token 时间数组。旧镜像仍可返回完整时间数组。任务的首次接单决定输出格式，重放沿用原事件。

FunASR 完成后尝试一次 HMAC 签名回调。Server 验签并核对提交、远端任务、事件 ID 和摘要。原始回执独立保留，需要声纹匹配时与匹配任务在同一事务提交，等待整轮结算后发布可编辑转写。其余回执直接发布转写。重复事件不会再次触发资产更新或纲要生成。提交回执事务后返回 `204`，按槽位派发的 ACS 实例即可接下一单，无需等待本地声纹匹配或积分结算。主动补取结果仍保留原确认流程。旧 ACK CPU 的显式确认覆盖回调成功响应丢失的情况。

回调等待期结束且本地没有终态时，Worker 从原实例的 `/v1/tasks/{task_id}/result` 获取事件。派发和补查都按数据库时钟判断是否到期。`409` 表示尚未完成，在执行期限内退避重试。`410` 时先核对本地是否已通过回调查收。兜底结果复用回调的写入事务，持久化后再用 `event_id` 调用 `/v1/tasks/{task_id}/ack`。任务、结果和提交幂等键保存在接收提交的进程内，保留原始 Resource 供实例重启后按业务策略恢复。

### Worker 中断与任务接力

滚动更新沿用服务原有排空机制。停止领单后，在途步骤仍续租。Worker 被强制终止后，Scheduler 在租约到期时把未完成的 ASR 尝试标为 `abandoned`，通过原 Outbox 投递给可用 Worker。默认租约 15 秒，Scheduler 默认每秒扫描，恢复耗时还取决于队列和可用副本。已放下租约等待远端的任务由回调或到期投递唤醒。原 Worker 即使稍后恢复，也须通过租约、版本和尝试编号校验才能写回。

| 接手时的记录 | 应用处理 |
| --- | --- |
| 原提交是否成功仍未知 | 核对原去向，用原提交键和回调地址向原实例重放。网络失败或普通代理 404 不足以认定丢失。 |
| 已有远端任务 ID | 继续等回调或拉取原任务。已过执行期限且未取消时，向可核实的原实例做最后一次有超时限制的查询。仍未完成时结束等待，保留原音，禁止盲目重传。 |
| 已有本地回执 | 接续确认和业务收尾。到期后即使远端 ACK 失败，也按已保存的回执完成任务。 |
| 已确认实例或任务丢失 | 只恢复所绑定的未完成任务，换提交标识隔离迟到回调。ACS 与 ACK CPU 共用一次恢复机会，第二次确认丢失后结束。 |

直接使用 ACK CPU 也按 `FUNASR_TASK_TIMEOUT_MS` 执行，首次收到 202 时起算。原来无限等待的在途任务在升级时沿用已保存的期限。上线前检查存量超期任务、长录音的 CPU 实际耗时和该配置。默认 30 分钟未必覆盖最长录音。最后一次补查、确认和本地收尾可能超过执行期限。远端 ACK 不可达时，已落库的文本仍可交付，远端缓存清理需等实例恢复或回收。

FunASR 的音频硬上限为六小时，`MAX_AUDIO_SECONDS` 可调低，`MAX_UPLOAD_MB` 单文件默认 1024 MiB。Server 通用上传的业务默认上限为 100 MiB，可通过 `storage.maxUploadBytes` 配置，仍受部署硬上限约束。长音频端到端验收需核对实际上传限制、暂存空间，以及 ACS Job 的运行期限能否覆盖启动、上传、推理和结果确认。启用回调配置时，默认使用下文已在 A10 验证异步转写的 `gpu-standard` 发布摘要。

上游验收报告记录 69 项测试通过，并以约 659 MiB 的六小时 WAV 验证上传、完整解码、查询和 ACK。该用例采用推理替身，目标 GPU 的转写耗时及端到端表现待实测。

## 配置

| 变量 | 含义 |
| --- | --- |
| `FUNASR_COMPUTE_PROVIDER` | `disabled`、`acs`、`fixed` 或 `ack-cpu`，默认 `disabled` |
| `FUNASR_CALLBACK_SECRET` | 仅 api-server。签名验证用共享密钥，启用时必填，与 FunASR 的 `CALLBACK_SECRET` 相同 |
| `FUNASR_API_TOKEN` | 仅 Worker。提交、查询及 ACK 使用，与 FunASR 的 `API_TOKEN` 相同 |
| `FUNASR_TASK_CREDITS` | 仅 api-server。每笔任务预计保留的额度，默认 0。设为正数时使用现有计费账本，任务失败或取消后释放 |
| `FUNASR_CALLBACK_WAIT_MS` | 仅 Worker。收到 202 后等回调多久才补查，默认 120000 毫秒 |
| `FUNASR_TASK_TIMEOUT_MS`、`FUNASR_UPLOAD_TIMEOUT_MS` | 仅 Worker。单笔转写和单次上传的等待预算，默认 1800000 和 120000 毫秒 |
| `FUNASR_IDLE_MS` | 仅 Worker。独立 `ack-cpu` 默认 300000 毫秒，`fixed` 和 `acs` 默认 10000 毫秒 |
| `FUNASR_ACK_SUBMISSION_CONCURRENCY` | 仅 ACK CPU Worker。可选并发上限 1–32，留空使用 `/readyz` 的 `max_concurrency` |
| `FUNASR_COMPUTE_FIXED_BASE_URL` | 固定 GPU 服务的 HTTP(S) origin |
| `FUNASR_COMPUTE_KUBE_API_URL` | ACS Kubernetes API 的私网 HTTPS origin |
| `FUNASR_COMPUTE_KUBE_CA_FILE` | API Server CA 的只读文件路径 |
| `FUNASR_COMPUTE_KUBE_TOKEN_FILE` | 可轮换的 Kubernetes bearer token 文件路径 |
| `FUNASR_COMPUTE_KUBE_CLIENT_CERTIFICATE_FILE`、`FUNASR_COMPUTE_KUBE_CLIENT_KEY_FILE` | 可替代 bearer token 的客户端证书和密钥文件路径 |
| `FUNASR_COMPUTE_NAMESPACE` | 专用于本适配器的 Kubernetes 命名空间 |
| `FUNASR_COMPUTE_API_SECRET_NAME`、`FUNASR_COMPUTE_IMAGE_PULL_SECRET_NAME` | 目标命名空间内已有的 FunASR API 和镜像拉取 Secret 名称。API Secret 的键为 `API_TOKEN` |
| `FUNASR_COMPUTE_CALLBACK_ORIGIN` | ACS Pod 能访问的 Server 私网 HTTP(S) origin，仅含协议、主机和端口。设置后，每个候选 Pod 通过 `CALLBACK_ALLOWED_ORIGINS` 限定回调目的地，并从现有 API Secret 的 `CALLBACK_SECRET` 键读取独立签名密钥 |
| `FUNASR_COMPUTE_POD_CIDRS` | 允许访问的 ACS Pod 私网 CIDR，多个值用逗号分隔 |
| `FUNASR_COMPUTE_IMAGE` | ACS 必填，Linux AMD64 Nano GPU 镜像的完整 `仓库@sha256:摘要` |
| `FUNASR_COMPUTE_CPU_IMAGE` | 可选的 Linux AMD64 Nano CPU 镜像摘要。设置后须配置 `FUNASR_COMPUTE_MAX_PODS`。两批 GPU 均失败后启用 CPU 候选。 |
| `FUNASR_COMPUTE_MAX_PODS` | ACS 池的分配总数上限，1–5。留空可继续沿用旧派发方式。 |
| `FUNASR_COMPUTE_FALLBACK` | ACS Worker 可设为 `ack-cpu`，使用测试环境的 FunASR 专用 ACK CPU 池。 |
| `FUNASR_ACK_CALLBACK_ORIGIN` | 启用 ACK 回退时的 CPU 私网回调 origin，沿用 ACK 集群内的 API Service |
| `FUNASR_COMPUTE_GPU_SCHEDULE_TIMEOUT_SECONDS` | 每批等待 Pod 调度的秒数，默认取 45 秒和启动期限中的较小值。范围为 1 秒至启动期限。 |
| `FUNASR_COMPUTE_CANDIDATES_JSON` | 可选。每项指定 `model`、`zone`、`driver`，可加 `resources`（`cpu`、`memoryGiB`）和实测 `inference`（`workers` 1–2、`cpuThreads`、可选 `nanoBatchSize` 1–32）。每路 CPU 线程乘实例数不得超过主机核数。配置了候选推理参数时覆盖全局 GPU 实例数，实际接单容量以 `/readyz` 为准。同一机型、可用区和主机规格算一个候选，最多 10 个。两档算力可分别指定参数，缺少专属配置时复用另一档。 |
| `FUNASR_COMPUTE_BATCH_SIZE` | 旧申请的每批并行候选数，默认 3，支持 1–8。新申请每批并行尝试名单中的所有候选。 |
| `FUNASR_COMPUTE_KUBE_REQUEST_TIMEOUT_MS` | 单次 Kubernetes 请求超时，默认 10000 毫秒 |
| `FUNASR_COMPUTE_STARTUP_TIMEOUT_SECONDS` | 每批启动期限，默认 600 秒 |
| `FUNASR_COMPUTE_LIFETIME_SECONDS` | 候选 Job 自启动起的最长运行时间，默认 3600 秒 |

### GPU 代表规格基准

2026-12-21 在代表性显存档位比较同一组 300 秒混合公开音频，得到以下候选配置。表中的吞吐为整张卡每秒处理的音频秒数，包含异步提交、结果领取和 ACK。

| GPU / 标称显存 | 主机 vCPU / 主存 | 推理实例 | 每实例 CPU 线程 | Nano 合批 | 实测吞吐 |
| --- | --- | ---: | ---: | ---: | ---: |
| T4 / 16 GB | 8 / 32 GiB | 2 | 4 | 16 | 32.8 |
| A10 / 24 GB | 6 / 24 GiB | 2 | 3 | 16 | 65.1 |
| L20 / 48 GB | 6 / 24 GiB | 2 | 3 | 16 | 105.6 |

T4 的合批比较使用 ECI 真机，A10 和 L20 使用 ACS。单卡 GPU 推理实例数继续限制为 1–2。增加到 3 个或更多实例的对照测试显示吞吐下降、显存峰值上升。6 核主机与相同卡型的 8 核主机在合批 16 时的吞吐差异约 0–2%。对于暂时未获得库存的 32 GB 档 G59，可从 A10 的 6 核、24 GiB 主存、2 实例、3 线程、合批 16 推算初始候选，实际可用容量和吞吐由该卡的就绪回执和运行数据确认。

按组合记录的实际 GPU/CPU 资源、持续负载与长录音指标，以及 GPU 费率临界比例和弹性预测依据见 [2026-12-21 算力基准归档](../benchmarks/2026-12-21-compute/README.md)。

无可用实例时按原流程冷启动。已有容量时，Worker 按派发顺序模拟继续排队和多申请一台两种情况。并行申请按配置中预计最先就绪的实测组合做乐观预测，T4、A10、L20 分别按约 186、74、55 秒模型启动时间另加 15 秒预留，按双路估算。库存不足时实际胜出的机型可能不同，后续使用真实就绪结果。无匹配组合按原 90 秒单路估计。任务排队满 15 秒且预计可提前完成至少 60 秒时扩容。全池任务均已超出预计处理时间且队首等待满 120 秒时保留扩容兜底。排队预测不延后已有机器可以立即接手的任务。

未匹配实测配置时，CPU 按 8 倍速估算，GPU 对 600 秒以内的音频按 15 倍速、超过 600 秒按 10 倍速估算。实例剩余寿命判断始终沿用保守估算与 60 秒交付余量。单任务实际执行期限由 Worker 的 `FUNASR_TASK_TIMEOUT_MS` 配置。

### 腾讯天籁兜底

仅 ACS 池的 Worker 读取 `TENCENT_TIANLAI_ENABLED`，默认关闭。开启时配置 `TENCENT_TIANLAI_SECRET_ID`、`TENCENT_TIANLAI_SECRET_KEY`，授予录音文件提交和结果查询权限。可选 `TENCENT_TIANLAI_HOTWORDS` 按 `花火|5,语音识别|5` 格式传入，最多 128 个词。Worker 使用标准 HTTPS 代理环境。实时语音临时凭据仍由 API 单独签发。

统一转写队列按任务归属确定天籁候选范围。用户上传音频、录音卡、用户导入的音视频链接和聊天媒体都参与同一套调度。首次提交要求没有上传记录和 GPU 恢复记录。后台采集任务只用 GPU。

每次派发先填满已就绪实例的空闲槽位。剩余任务按队列顺序预计完成时间，从任务创建起算，录音 2 分钟以内目标 1 分钟，2 至 30 分钟目标 5 分钟，超过 30 分钟目标 9 分钟，未知时长按 5 分钟。已有实例预计能按时完成时留在原队列。超出目标的用户首次转写，按 A10 BestEffort 每小时 3.192 元、启动 89 秒、双槽处理和配置的空闲时长，和天籁每音频小时 0.8 元比较。预计新开 GPU 能按时完成且更省时沿用原扩容逻辑，其余由天籁兜底。费用和耗时为调度估算，实际机型、抢占、计费区间和任务到达间隔会影响结果。

天籁使用 `16k_zh_en_meeting`，单声道、自动说话人分离，按句保存正文、发言人和毫秒时间戳。服务端沿用现有声纹和转写入库。选中天籁后，Worker 检查音频格式、大小和已知时长。视频按提取后的音轨计算。腾讯云 URL 模式支持最大 1 GB、最长 5 小时。Worker 通过现有 OSS 公网签名端点为指定对象生成有效期 15 分钟的 HTTPS GET 链接，以 `SourceType=0` 提交，链接仅在内存中使用。内部服务继续使用内网 OSS。

Worker 持久化任务号后轮询，超限、签名失败、超时、拒绝或缺少必要字段时回退原算力池，同一提交只调用一次天籁。明确选择 ACK CPU 的任务沿用其指定策略。日志记录最终处理引擎，已发起的提交计入上传次数。

停用时关闭 Worker 开关，先确认天籁在途任务已经结束或回退，再回退旧镜像。价格和传输限制见 [腾讯云录音文件 API](https://cloud.tencent.com/document/product/1093/37823)、[腾讯云计费](https://cloud.tencent.com/document/product/1093/35686)、[ACS 计费](https://help.aliyun.com/zh/cs/product-overview/product-billing-rules)。

### ACS GPU 优先，ACK CPU 接管

GPU 镜像摘要写入 Worker 的 `FUNASR_COMPUTE_IMAGE`。同一提交构建的 AMD64 Nano CPU 镜像配置在 ACK `ns-applications` 命名空间中的 `funasr-cpu` Deployment。排空旧转写后更新镜像。CPU 初始使用 `CPU_WORKERS=1`、`CPU_THREADS=4`，通过 `/readyz` 验证模型、设备和接单容量。沿用 FunASR 专用 ACK 节点池、`FUNASR_ACK_*` 参数和集群内回调。Worker 设置 `FUNASR_COMPUTE_PROVIDER=acs`、`FUNASR_COMPUTE_FALLBACK=ack-cpu`，API 保持启用 ASR 和原签名密钥。

每批 GPU 都未调度时默认等 45 秒。已调度的 GPU 拥有完整的启动期限，默认 600 秒。两批全部未调度时，GPU 申请合计约 90 秒，另计轮询和回收。只有尚未绑定远端地址的任务可进入 ACK CPU 队列。转写一旦提交，查询、回调和确认继续使用已记录的地址。

FunASR 的 ACK 池只在有转写 CPU 需求时扩容。回退任务在取得 Nano 的 CPU 槽位前只计入等待队列。已有入队和回调格式沿用，数据库无需迁移。

| 默认批次 | 并行申请 |
| --- | --- |
| 第一批 | BestEffort，I 区 A10、G28Ti、L20N，H 区 G28Ti，L 区 G49E、G59、L20 |
| 第二批 | 对第一批的同一份名单申请默认型 |

新申请先尝试 BestEffort 批次，批内没有可用实例且回收完成后才申请默认型。任务已确认原 Pod 丢失并进入一次恢复时，若需要新申请，从已有默认型批次开始，继续沿用后续 CPU 回退。共享池已有空位时优先使用可用的非 BestEffort 算力，没有其他即用空位时仍可使用健康的 BestEffort。原提交回执隔离及一次恢复预算照常执行。升级前已创建的申请按原批次继续。适配器在 Pod 模板设置 `alibabacloud.com/compute-class: gpu`，用 `alibabacloud.com/compute-qos` 指定算力质量。`best-effort` 使用动态库存，运行中回收前约五分钟会产生 `BestEffortToBeReleased` 事件。整轮等待时间取决于实际尝试的批数、回收确认和轮询间隔。 [ACS 算力质量](https://help.aliyun.com/zh/cs/user-guide/acs-pod-instance-overview) · [BestEffort 回收](https://help.aliyun.com/zh/cs/user-guide/besteeffort-instance-overview)

L 区 L20NE 可通过自定义配置使用，驱动为 `580.126.09-open`。以下示例用 I 区 A10 和 L 区 L20NE 替换默认名单。

```json
[
  { "model": "A10", "zone": "cn-beijing-i", "driver": "580.95.05-open" },
  { "model": "L20NE", "zone": "cn-beijing-l", "driver": "580.126.09-open", "resources": { "cpu": 8, "memoryGiB": 32 } }
]
```

ACS 模式要求 Kubernetes 1.34 或以上。适配器身份仅需目标命名空间的 ConfigMap 读取、创建、更新、删除，Job 读取、列表、创建、删除，以及 Pod 列表权限。运行时通过只读文件提供并轮换 Kubernetes 凭据。Worker 需要能直连对应 VPC 的 Pod IP 和 8000 端口，并由上层 ASR 客户端从可信配置取得同一 API token。 [ACS GPU 配置](https://help.aliyun.com/zh/cs/user-guide/pod-gpu-model-and-driver-version) · [Kubernetes Job 生命周期](https://kubernetes.io/docs/concepts/workloads/controllers/job/)

启用时为 api-server 和 Worker 设置同一 `FUNASR_COMPUTE_PROVIDER`，并验证 FunASR Pod 能通过私网主动访问 Server 的 `/internal/v1/funasr/callbacks/…`。固定 GPU 在自身部署中设置 `CALLBACK_ALLOWED_ORIGINS` 和 `CALLBACK_SECRET`。两种算力来源共用同一业务流程。切换算力配置前，先让原 Worker 完成在途任务与回收。现有 Kubernetes 凭据路径由 Worker 的只读挂载提供。

## 北京可选 GPU 与镜像

单卡显存大于 2 GB 且通过真实 FunASR 转写的组合可纳入常用候选。优先覆盖不同可用区和卡型，再为有需求的卡型补充合适的 CPU 与内存档位。同一卡型在同一区的不同规格可能共用库存。 [ACS 单卡规格](https://help.aliyun.com/zh/cs/user-guide/gpu-families-supported-by-acs/) · [ACS 虚拟节点与交换机](https://help.aliyun.com/zh/cs/user-guide/create-a-virtual-node-and-update-the-switch-configuration)

先从包含六小时改动的 `huahuo-funasr` 版本构建一个 `nvidia-modern` 的 `linux/amd64` 镜像，供北京 ACS 整卡候选共用。`huahuo-funasr` 提交 `13ea25c` 的 `Dockerfile` 使用 PyTorch 2.8.0、CUDA 12.8 和完整模型集，默认 `BATCH_SIZE_S=120`，发布构建检查包含 Blackwell 的 CUDA 内核。L20 与 GN8IS 是同一卡型，ACS 示例和 ACK 接入 ACS 示例分别使用这两个值。 [NVIDIA CUDA 架构矩阵](https://docs.nvidia.com/datacenter/tesla/drivers/latest/cuda-toolkit-driver-and-architecture-matrix.html) · [ACS L20 示例](https://help.aliyun.com/en/cs/user-guide/accelerate-wan2-1-video-generation-with-deepgpu) · [ACK GN8IS 示例](https://help.aliyun.com/zh/cs/user-guide/access-acs-computing-power-in-an-ack-cluster)

以下是阿里云公开列出的北京 NVIDIA 整卡候选。实际能否分配取决于目标集群的虚拟节点、交换机可用 IP、账号配额和当时库存。T4 的 ACS 可用区公开表未列北京，D 区的 PPU 使用独立设备和驱动体系。 [ACS 可用区](https://help.aliyun.com/zh/cs/user-guide/gpu/) · [ACS 驱动版本](https://help.aliyun.com/zh/cs/user-guide/list-of-gpu-driver-versions-supported-by-acs/)

| 卡型 | 北京可用区 | 单卡显存 | 驱动标签 |
| --- | --- | --- | --- |
| `A10` | `cn-beijing-i` | 24 GB | `580.95.05-open` |
| `G49E`、`L20`（`GN8IS`） | `cn-beijing-l` | 各 48 GB | `580.95.05-open` |
| `L20N` | `cn-beijing-i` | 48 GB | `580.95.05-open` |
| `G59` | `cn-beijing-l` | 32 GB | `580.95.05-open` |
| `L20NE` | `cn-beijing-l` | 72 GB | `580.126.09-open` |
| `G28Ti` | `cn-beijing-h`、`cn-beijing-i` | 11 GB | `580.95.05-open` |
| `GU8TF`、`GU8TEF` | `cn-beijing-d` | 96 GB、141 GB | `580.95.05-open` |

表中各卡型均可按 ACS 单卡规格和 FunASR 实测为候选选择 CPU 与内存。优先在已有可调度区扩充候选，纳入 D 区前确认虚拟节点覆盖、Pod 地址允许范围和 Worker 私网连通。候选持续 `Pending` 时应查看 Pod 事件，确认库存、配额和调度约束。 [ACS 单卡规格](https://help.aliyun.com/zh/cs/user-guide/gpu-families-supported-by-acs/) · [候选配置](../../src/integrations/funasr-compute/config.ts) · [Job 申请与启动期限](../../src/integrations/funasr-compute/acs.ts) · [ACS GPU 调度事件](https://help.aliyun.com/zh/cs/user-guide/acs-pod-custom-events)

按 `huahuo-funasr` 的 `docs/ask.md` 确认实际 GPU、驱动和 PyTorch CUDA 架构，用代表性公开音频记录转写耗时、显存和主存峰值。运行时按 Pod Ready 和 `/readyz` 返回 `cuda:0` 选定已加载模型的候选。11 GB 的 G28Ti 可先用同一镜像单独验证较小的 `BATCH_SIZE_S`，适配器当前未提供该环境变量的候选级配置。

ACS ImageCache 可选用于缩短镜像拉取。阿里云当前只为 `G59`、`G49E`、`L20`（`GN8IS`）提供 `linux/amd64` GPU 镜像缓存，使用缓存的加速费用覆盖 Pod 的完整计费时长，超出地域免费额度还会产生缓存存储费。先记录分配 GPU、镜像拉取完成和 `/readyz` 三个时间点。评估缓存时，用同一固定镜像摘要做对照，读取 Pod 的 `image.alibabacloud.com/matched-image-caches` 注解确认命中。以省下的算力费和整段缓存费比较是否划算。本轮未启用或创建缓存。 [ACS 镜像缓存支持范围与计费](https://help.aliyun.com/zh/cs/user-guide/accelerate-acs-pod-startup-using-image-caching)

2 GB 的 ASK/ECI A10 1/12 走独立验证路径，使用 `a10-2gb` 镜像。它使用 CUDA 11.8、轻量中文标点模型和默认 `BATCH_SIZE_S=10`。`huahuo-funasr` 的 `deploy/ask-smoke.yaml` 用 `k8s.aliyun.com/eci-use-specs` 申请 `ecs.sgn7i-vws-m2.xlarge`，该规格为 4 vCPU、15.5 GiB 主存、2 GB 显存，默认 GRID 470 驱动。该路径要求独立的调度入口，并验收 CUDA 次版本兼容和实际推理显存峰值。当前 ACS 适配器申请的是 `nvidia.com/gpu: 1`，更换镜像仅改变容器运行时。 [ECI 规格与驱动](https://help.aliyun.com/zh/ack/serverless-kubernetes/user-guide/create-an-eci-pod) · [A10 vGPU 规格](https://help.aliyun.com/en/egs/vgpu-accelerated-instance-families) · [CUDA 次版本兼容](https://docs.nvidia.com/deploy/cuda-compatibility/latest/minor-version-compatibility.html)

## 验收范围

此前单 A10 试跑验证了当时镜像的拉取与模型就绪。最新 `gpu-standard` 的独立云端验证见下文。

下文 Node01 实测使用 2026-11-25 当时的批次和算力质量。2026-12-12 共享 test 首批取得了 I 区 A10 `best-effort`，该实例完成三小时录音转写。实际库存随申请时间变化。

`pnpm typecheck`、`pnpm lint`、`pnpm build` 通过。构建后 `pnpm test` 通过 1,180 项，其中 29 项覆盖本适配器。真实隔离 PostgreSQL 和 Redis 的 `pnpm test:integration` 通过 459 项，跳过 7 项，覆盖现有任务投递、Worker 及 Scheduler 回归。

扩展候选主机规格后，类型检查、Lint、构建和 1,188 项单元与契约测试通过。其中 37 项覆盖算力适配器，包含候选去重、Job 资源和旧申请的恢复与释放。Job 请求使用 Kubernetes 替身验证，新档位的实机分配仍待验收。

初版八候选并行方案以 Kubernetes 替身验证同一轮提交八个单卡 Job，当时的类型检查、变更文件的 Lint 和 1,188 项单元与契约测试通过。

分批方案通过类型检查、变更文件的 Lint、构建和 1,194 项单元与契约测试。其中 43 项覆盖算力适配器，验证默认 3、3、2 批次、上一批回收后推进、首批胜出后停止后续申请，以及写入响应丢失和轮询取消时的恢复。

### Node01 实机验证（2026-11-25）

Node01 使用本仓构建后的适配器连接北京测试 ACS 集群，以 `FUNASR_COMPUTE_IMAGE` 覆盖为 `gpu-standard` 发布摘要 `sha256:58492f5445e18d102718de536b110b12fbc03278e94a41bc55e73f75d4349cbf`，源提交为 `1fde9be`。候选仍按默认分批，测试每批启动上限设为 300 秒，单个 Job 最长运行 900 秒。使用 Node01 已有的 Node 容器，在宿主机网络直接访问 Pod 私网地址。公用样例来自镜像内模型随附的普通话 WAV，并按模型清单验证 SHA-256。 [镜像发布回执](https://github.com/kyriswu/huahuo-funasr/actions/runs/45625249683/job/139244043213)

| 环节 | 实测结果 |
| --- | --- |
| 申请与选胜 | 首批提交 A10、G28Ti、G49E 三个 Job，北京 I 区 A10 获胜。其余两项持续 `Pending`，胜出后回收，第二、三批未提交。 |
| 镜像与模型 | A10 的 `Pulling` 到 `Pulled` 事件间隔约 1 秒，`Started` 到首次观察到 `Ready` 约 34 秒。首次观察到 `Ready` 距申请约 52 秒，其他候选回收确认后约 55 秒交付地址。 |
| 真实转写 | Node01 直连 `/readyz` 得到 `cuda:0`。4.523 秒公开样例提交返回 `202`，约 3 秒的轮询间隔后取得 15 字、1 段转写结果。ACK 返回 `200`，再次取结果返回 `410`。 |
| 回收 | 主动释放约 22 秒后，本轮 Job、Pod、ConfigMap 均为 0。临时 API 和镜像拉取 Secret 已删除，云助手退出码为 0。整次运行约 80 秒。 |

本地脱敏记录为 `.local/funasr-acs-gpu-standard-smoke/smoke-events.jsonl`。本次走主动查询和 ACK，验收范围为 Node01 执行适配器和真实 GPU 推理。Server 转写链路另用隔离 PostgreSQL、Redis 和 FunASR HTTP 替身验证。真实跨集群回调、长录音与镜像缓存命中仍待独立验收。本次未开启 ACS ImageCache，拉取事件仅代表这一轮的观测。

### 新版 gpu-standard 的 A10 mmap 对照（2026-11-25）

Node01 在北京 I 区顺序申请两个新 Pod。同一物理 A10、4 vCPU、15 GiB、驱动 `580.95.05`、同一镜像摘要 `sha256:79b67dbe71f5f733fd75aa125bde89c27c9e35118ac2032c7e13e7cef41afc9f`，只切换 `MODEL_CHECKPOINT_MMAP`。每轮都处理同一段 4.523 秒公开模型样例，使用 150 毫秒间隔查询完成结果并 ACK。 [镜像发布](https://github.com/kyriswu/huahuo-funasr/actions/runs/45644740642)

| 测量项（秒） | `mmap=0` | `mmap=1` |
| --- | ---: | ---: |
| Job 提交到首次观察到 Pod Ready | 51.415 | 51.407 |
| FunASR 内部启动 | 30.595 | 29.855 |
| 导入 PyTorch／FunASR | 1.819／4.444 | 1.645／4.431 |
| CUDA 初始化／模型校验 | 0.217／2.845 | 0.216／2.871 |
| 加载 ASR／VAD | 2.388／0.021 | 2.232／0.021 |
| 加载标点／说话人模型 | 17.986／0.219 | 17.569／0.220 |
| 提交音频到首次读到结果 | 1.154 | 1.166 |
| FunASR 报告的 `processing_seconds` | 0.921 | 0.921 |

ASR 和标点检查点实际使用 mmap，VAD 和说话人检查点继续走标准读取。正文、分段、时间戳和说话人字段的完整 SHA-256 相同。内部启动短了 0.740 秒，Job 到就绪与首条结果时间近似持平。每个配置各测一次，第二轮可能受底层页缓存影响。两轮的 Job、Pod 和临时 Secret 均已确认回收。完整分段与回收记录位于 `.local/funasr-mmap-ab-20261125233333/comparison.json`。
