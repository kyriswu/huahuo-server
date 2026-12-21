# 处理节点按需运行

文档解析由 `huahuo-doc-parse` 提供。该项目使用 Docling 和 CPU 推理，支持 ARM64 与 AMD64。Server 支持已登记的 CPU ECS 和按任务管理的 ACK CPU 节点池。 [解析服务源码](https://github.com/kyriswu/huahuo-doc-parse/blob/main/README.md)

## ACK CPU 按任务申请和回收

测试环境的 Docling 使用一个专用节点池 `nodepool-docling-elastic`。Worker 通过 ACK 私网 API 按需申请 0–5 台。一个 StatefulSet 管理五个 Docling Pod，强制主机反亲和保证每台节点最多运行一个 Docling Pod。首个待解析任务触发第一台，排队预测达到阈值时继续申请节点。 [节点池配置](../../deploy/k8s/README.md#测试-cpu-节点池)

各数据库角色使用同一组 `PROCESSING_NODE_DOCUMENT_ACK_*` 配置。 `POOL_ID` 填写唯一 Docling 池 ID。 `ENDPOINTS` 填写 StatefulSet 五个 Pod 的固定集群内地址，用逗号分隔，地址数量即节点上限。只在 Worker 开启 `PROCESSING_NODES_CLOUD_CONTROL_ENABLED=true`。测试 ACK 节点每 Pod 同时活动 4 份文档，调度配置 `PROCESSING_NODE_DOCUMENT_ACK_CONCURRENCY=4` 与 StatefulSet 的 `DOCLING_MAX_ACTIVE_JOBS=4` 一致。五个节点全部就绪时容量为 20 份。 [环境示例](../../deploy/k8s/config/common.env.example)

调整 ACK 文档并发前，先排空旧 Worker 的文档分配，同步解析服务与各角色的额度。新 Worker 启动时检查 Redis 端点的协调配置签名；对于仅容量变化且已排空的端点，使用既有控制锁和配置更新协议同步签名，保留历史任务回执。存在未结算分配或其他协调配置差异时，启动继续保护原协调状态，等待配置和占用核对。

Docling CPU 镜像可在测试和生产复用。同一版本从各环境可访问的 ACR 内网地址按摘要部署。

| 配置位置 | 随环境注入的值 |
| --- | --- |
| 本环境的 `docling-cpu-runtime` Secret | 独立的 OSS 桶与授权、OSS 地域和内网地址、图片写入前缀、本环境的私网回调主机名。Docling 前缀与本环境 Server 的前缀加 `/resources` 对齐。使用临时凭据时一并注入 `ALIYUN_RAM_SECURITY_TOKEN`。缺少必填 Secret 键时 Kubernetes 不启动容器。 |
| Docling StatefulSet | 集群、命名空间、节点池和镜像内网拉取地址按部署目标选定。CPU、内存以及 `DOCLING_WORKERS`、`DOCLING_THREADS`、`DOCLING_MAX_ACTIVE_JOBS`、`DOCLING_STARTUP_TIMEOUT_SECONDS` 按节点规格在部署时配置。 |
| 内网 Server Worker | 调度目标使用本环境 Docling Pod 的固定 DNS 地址，回调使用本环境 Server 的私网 `API_SERVICE_BASE_URL`，主机名与 Docling 的回调白名单对齐。启用 ACK 调度时，地域、集群、节点池、并发和启停时限在 Worker 的部署配置中填写。 |

文件大小、请求大小、最大页数和图片上传并发已有可选环境参数。使用现有默认值，只有业务文件限制或实际吞吐要求改变时调整。模型、字体和解析逻辑随镜像一起发布。 [运行参数模板](../../deploy/k8s/config/docling-cpu-runtime.env.example) · [部署清单](../../deploy/k8s/docling-cpu.yaml)

测试节点池的 32 vCPU 代表规格使用 4 个解析进程、每进程 4 线程、4 个活动作业。相同 24 页混合文档实测约 65.8 页/分钟，相比 8 进程 × 4 线程约 55.9 页/分钟，同时降低内存峰值。启动参数按 Pod 实际可用逻辑核数计算进程数量，对 48 和 64 vCPU 分别采用 6 和 8 个进程，每进程最多 4 线程，每 Pod 活动作业上限为 4。48 核配置为核数推算。发布后的真实 ACK 节点分配到 `ecs.c7a.16xlarge`（64 vCPU），实际启动 8 进程 × 4 线程，同时处理四份 24 页样本，含真实 OSS 资源回执的温机吞吐约 117 页/分钟。

2026-12-21 对相同的 8 页和 24 页文字、扫描及表格混合文档进行真机基准。下表保留更换节点规格时的参考配置，长文档吞吐使用 24 页样本，最大已验证并发使用 8 页样本。

| vCPU / 测试主存 | 推荐进程 × 线程 | 活动作业 | 布局合批 / 分块页数 | 长文档页/分钟 | 最大已验证作业数 |
| --- | --- | ---: | --- | ---: | ---: |
| 4 / 16 GiB | 4 × 1 | 2 | 4 / 4 | 18.9 | 4 |
| 8 / 24 GiB | 4 × 2 | 2 | 4 / 4 | 36.7 | 8 |
| 16 / 32 GiB | 8 × 2 | 4 | 4 / 4 | 52.4 | 8 |
| 32 / 64 GiB | 4 × 4 | 4 | 8 / 12 | 65.8 | 12 |

8 核长文档增加到 4 个活动作业仅提升约 5.5% 吞吐，同时 P95 从约 80 秒增至 154 秒，推荐保留 2 个。32 核短文档从 4 个作业增至 8 或 12 个作业时吞吐下降。当前 StatefulSet 面向申请 28 vCPU 的节点池使用 32 核代表配置。将来切换到 4、8、16 核规格时，可使用表中的进程、线程、作业及分块参数，并同步调整 Server 的文档节点容量。

逐组合 CSV、结构化测量、合成文档原件及弹性预测的费用计算依据见 [2026-12-21 算力基准归档](../benchmarks/2026-12-21-compute/README.md)。

Docling StatefulSet 使用 `Parallel` 创建副本，由一个 Headless Service 提供每个 Pod 的稳定 DNS。Worker 只向 `/ready` 通过的 Pod 提交任务。保留针对同命名空间 Server Worker 和 Admin 的 NetworkPolicy。App 通过原业务 API 提交任务，由内网 Worker 调度。生产 Server 当前走已登记的文档处理节点，ACK 文档调度目前在测试环境启用。

API 创建需要文档解析的业务任务时，在同一事务登记到公共文档队列。Worker 每轮协调都能看到尚未领取的任务。领取后，节点分配记录在同一事务接替排队标记。等待扩容和模型就绪期间，解析任务让出 Worker 执行槽。ACK Docling 请求使用回执 UUID，提交前将它和两分钟提交截止时间持久化，通过 `PUT /jobs/{job_id}` 提交。注册节点沿用 `/extract-async`。受理后，任务继续由原服务回调或查询。提交、解析、结果领取、取消确认和结果未知的请求都持有占用。文档占用清空且空闲窗口结束后，Worker 申请缩容。ACK 回读归零后显示「待命」。文档解析和语音转写可在「运行配置 → 处理节点」查看各自的队列和节点状态。

ACK 提交应答丢失时，Worker 沿用原分配和回执，每 10 秒在原节点查询固定 ID 及原提交截止时间。已受理时恢复既有任务；节点明确返回绑定 ID 的 `410 submission_expired` 时，迟到的上传也不能启动解析，结算分配并进入原有任务重试或取消流程。网络持续不可达时继续保护占用，沿用既有回调截止时间。这次切换应先发布支持固定 ID 的 Docling 镜像，再滚动 Worker、Scheduler 和 API。

切换部署前等原服务的在途解析和结果领取完成，保留旧节点直到已有任务结算。替换文档池、Service 地址、并发或镜像前，先排空旧 Docling 任务并等节点池回到零。管理后台试用也占用解析节点。试用进程异常退出且远端结果未知时，需核实远端终态才能释放该次占用。

业务文档在队满时沿用原任务等待。Worker 写入向 Docling 提交的意图时才将该分配计为在途。确认尚未提交的取消、超时和最终失败会结清分配。一份结果未知的任务占用一个名额，其他名额继续服从节点并发限制。

等待实例、解析服务就绪或可用名额时每 1 秒续跑，与 FunASR 共用算力就绪轮询间隔。 完全待命且云端已确认节点归零时，每 30 秒回读 ACK；PostgreSQL 需求仍按 1 秒检查，新任务到来后立即恢复云端检查。等待队列已满时每 10 秒续跑。调度时间不晚于当前阶段的截止时间。启动预算取处理节点的 `startupSeconds`，排队预算取 `queueSeconds`，已提交请求使用原有回调截止时间。聊天 PDF 在取得名额后校验文件头，提交和保存解析内容前复核会话及附件。

上层业务已结束时，Worker 按原解析请求结算。在本地确认尚未提交时立即释放。已提交且仍无终态时最多发一次取消，按原回调或状态查询确认，截止时间到达后收尾。业务已失效的回调只保留结算信息，释放后由 ACK 的现有空闲窗口决定何时缩容。

已受理任务沿用回调截止时间。Worker 优先处理已经落库的有效回调。持续查不到远端任务，或提交结果未知且等到截止仍无回调时，本次任务以 `DOCUMENT_EXTRACTION_TIMEOUT` 失败。用户已请求取消的任务按取消结算。超时释放服务端名额，远端可能短时继续运行，迟到回调只确认收件。Scheduler 通过原任务唤醒到期请求。 [调度回归](../../tests/integration/document-extraction.test.ts)

升级前核对旧版本残留的分配时，按请求 ID 查 `processing_node_assignments` 和对应任务。旧任务处于失败或取消、`external_state` 为 `none`，且解码后的 `bound` 与分配指向同一请求，才属于可定向结算的未提交分配。其余占用按已有回调及远端状态核实。

### 部署和验收 Docling 池

测试 Docling 节点池使用 32–64 vCPU、64–128 GiB 的 x86 CPU 实例范围。StatefulSet 的 CPU 申请为 28 核，给 ACK 系统组件预留部分可调度 CPU。启动时按容器可用核数设置进程数，每个进程最多 4 个推理线程。32、48、64 核节点分别对应 4×4、6×4、8×4 的进程和线程配置。

运行 `python3 deploy/k8s/render-docling-cpu.py --node-pool <Docling 池 ID>` 生成一个 StatefulSet、一个 Headless Service 和 NetworkPolicy。对 test 做服务端 dry-run 后应用。Pod 地址为 `docling-cpu-0.docling-cpu-headless.ns-applications.svc.cluster.local` 至序号 4，查询、取消和结果领取继续使用原接单 Pod 地址。全部 Pod 通过主机级反亲和分布在不同节点。

启用测试 ACK 路由后，Worker 会先检查已授权原文件的轻量提取资格。UTF-8 TXT、Markdown 和高置信度单栏 PDF 可在现有任务里直接写回。轻量 PDF 逐页验证可见原生文字，支持显式纯黑填充，限制为 2 MiB、12 页、2 秒。超出预算或检查未通过的文件随后登记到 Docling 节点队列。PDF 发往 ACK Docling 时会开启区域 OCR，已有充分文字层的图片会跳过识别。

指向本平台 OSS 的签名链接须通过 Resource 用户归属和原件版本校验。RAG 未显式给出 Resource ID 时可从本平台文件地址定位后认领。其他白名单链接在 Worker 选定路由后才登记 ACK 需求，已有 URI 解析节点优先处理。若只配置 ACK Docling，Worker 在记录远端提交前将链接下载到有大小和时间预算的临时文件，以 multipart 交给 Docling；每跳重新检查白名单和公网地址，结束后清理临时文件。文件级错误回执兼容 `input_index` 和 `index` 两种序号。

后台当前 Pod 列表包括 StatefulSet 保留的 Pending 副本。调度节点为空表示尚未分配机器，显示的 CPU、内存申请量是 Pod 配置。实际节点数量由 ACK 节点池回读，池归零期间五个待调度副本不会占用节点算力。

查看 `document_lightweight_probe_total` 的判定原因，以及 `document_stage_duration_seconds` 的检查、节点受理、解析和发布阶段。节点申请和就绪时间仍由 ACK 协调器记录。配置线程前以目标节点 `/ready` 的架构信息和真实样本的墙钟时间为准。`pipeline_total` 累加了各页块的推理用时，各页块可以同时执行。

一次轻量 PDF 检查已读到的页数随原任务回执保存。Worker 按四路 8 页约 23 秒、24 页约 50 秒的基准估时，中间页数线性插值，缺少页数时沿用文件大小分档。已有节点从原有 `/ready` 响应读取进程数，按 32 和 64 核实测吞吐修正单路时间，48 核用两者中间值。未就绪节点和无进程信息的节点按 64 核基准预测。实际派发仍需就绪确认。

Worker 用当前占用、正在启动的节点和待处理队列模拟下一次扩容。默认给新节点预留 180 秒，预计队尾至少提前 30 秒或已等待 180 秒且全池无空位时再申请，最多五台。ACK 成员的创建时间用于估计尚未就绪的节点。已超过启动估时且不可达的节点不再提供预计容量。如果已有排队任务而全部有效容量耗尽，直接申请一台。扩容期间已就绪 Pod 继续接单。

启动超时沿用 `PROCESSING_NODE_DOCUMENT_ACK_STARTUP_SECONDS`。已分配实例以 ACK 成员的实际创建时间计算启动窗口，全池无就绪容量且每个可用候选实例都已耗尽窗口时报告启动超时。扩容请求尚有实例未分配时，沿用该请求的时间等待云端分配。成员回读不完整时等待下一次观测。就绪日志中已绑定实例的 `startupMs` 由该实例的创建时间计算。

队列为空时，Worker 按 ECS 实例统计所有未结算分配和最近结算时间。空闲窗口沿用配置时长除以实际节点数，默认三台约 100 秒、五台 60 秒。解析任务占有的原实例始终受到保护。空闲实例通过 ACK `RemoveNodePoolNodes` 指定 ID 并释放，其他实例继续处理已有工作。按官方 SDK 将 `instance_ids` 序列化为查询参数中的 JSON 数组，排水和释放标记也使用查询参数。原池协调锁内先记录待移除 ID，再发起云请求。移除状态未确认时，待移除实例不接新任务。回读收敛后继续扩容或缩容，全部任务正常结束且持续无需求时整池归零。

Docling 通过 Downward API 配置 `DOCLING_POD_UID`、`DOCLING_NODE_NAME`，就绪响应带上 Pod UID 和节点名。Worker 通过 `DescribeClusterNodes` 核对节点名对应的 ECS 实例，将实例 ID 和 Pod UID 写入原任务分配快照。提交和查询携带 `X-Docling-Pod-UID`，Pod 重建后拒绝旧身份请求，避免旧任务在另一台机器被误接收或误判过期。历史未携带实例身份的分配在结算后的空闲窗口结束前保护全池。Worker 的现有 RAM 身份需要测试集群的 `cs:DescribeClusterNodes` 和 `cs:RemoveNodePoolNodes` 权限。参见 [Docling 调度回归](../../tests/integration/document-extraction.test.ts)、[ACK 成员查询](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-describeclusternodes) 和 [ACK 指定节点移除](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-removenodepoolnodes)。

从旧 Deployment 切换时，先上线兼容旧地址的 Server 版本并确认队列与节点池归零。将新 StatefulSet 和 Headless Service 准备就绪，停旧副本，向四个数据库角色同步新地址，再启用五个新副本。确认业务使用新 Pod 地址后退役旧工作负载。更新镜像或分块参数时先结算任务并等池归零，更新模板并确认五个未调度副本均使用新版本。初次启用 Pod 身份字段前须完成 Server 四个数据库角色更新和旧 Worker、Admin 退出，保证所有接新任务的调用方均可持久化并校验绑定。后续回退到不支持身份校验的解析镜像前同样先排空。通过 `document.ack.resize_requested`、`document.ack.remove_requested`、`document.ack.remove_confirmed`、Pod 的绑定节点及就绪状态验证实际容量。队列清空后核对期望和实际容量均为 0。

2026-11-15 起，正式配置入口为 PostgreSQL + Admin「运行配置」。节点登记、业务参数、ENV 边界、API 与部署验收点以 [运行配置手册](runtime-configuration.md) 为准。旧 DOCUMENT_PARSER 环境项不再控制生产目标。

每个 Worker 复用一个 `ProcessingNodes(pool, config)`，按节点复用 Redis 连接；Scheduler 在同一角色内为各登记节点维护事件监听，约 30 秒刷新登记列表，不增加新容器。示意：

```ts
const nodes = new ProcessingNodes(pool, config);
const result = await nodes.withNode('document', {requestId, fingerprint}, async context => {
  // 所属 Service 已完成用户/工作区归属、任务执行租约校验。
  // 保存提交意图、等待远端终态、收齐输出，在持久事务 fencing 成功后返回。
  return parseAndCommit(context);
});
// 优雅退出、等待业务任务结束后：await nodes.close()
```

正式文档业务由 `ManagedDocumentExtractor` 使用 `bound`、`intent` 和 `job` 记录恢复异步解析。语音转写由 FunASR Worker 协调。 [转写算力手册](funasr-compute.md)

## 机器级协调与安全停机

同一 ECS 只登记一次；其全部能力共享 UUID 对应的 Redis hash slot、FIFO、并发、过渡锁与未知任务占用。PG 保存请求到节点的不可变绑定。默认整机并发 1、等待容量 128、空闲 60 秒、启动 600 秒、排队 3600 秒。容量/时限在 Admin，部署协调租约默认 30 秒、回执保留 24 小时；多副本必须使用相同 Redis 前缀与协调配置。

请求先分配节点、登记及领取名额，再核对实例/健康；Running 复用，Starting 等待，Stopped 才按持久意图发一次启动。地址必须匹配 ECS 私网 IP，禁止 URL 内凭据/重定向。健康 200 不代表 OCR 质量通过。

每台 ECS 事件驱动空闲定时；正常忙碌/过渡状态保留原一分钟兜底，确认 StopCharging 后休眠等事件。停机前同时要求 PG 无未结算分配、Redis 无排队/活动/未知任务，并在查询云后原子重检到达的新请求。停止固定 `StoppedMode=StopCharging`、`ForceStop=false`，启动固定 `InitLocalDisk=false`。只在读取 Stopped 且 StopCharging 后报告成功，其他停机状态阻断。

远端提交或停止结果不明时保存过渡记录并核实。租约过期、Redis 丢失或数据库故障时保留已有占用。Worker 只在确认未提交、已有持久终态，或业务文档达到回调截止时间时结算该次文档分配。云停机结果仍以实例回读为准。CLI 只读状态。管理后台试用的未知占用在人工核实前可能继续计费。

## A10 ECS 缺货回退 ECI

GPU 文档 ECS 节点可在 Admin 的可选 `eciFallback` 填入完整参数：

```json
{
  "vpcId":"vpc-…",
  "securityGroupId":"sg-…",
  "vSwitchIds":["vsw-…"],
  "instanceTypes":["ecs.gn7i-c8g1.2xlarge","ecs.gn7i-c16g1.4xlarge","ecs.gn7i-c32g1.8xlarge","ecs.gn7i-c48g1.12xlarge"],
  "image":"huahuo-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/ai_service/xberg@sha256:152b65be33a26cfbe0a0dc24f2aea399965bf85b98bd97b2016aced02131a6c7",
  "acrInstanceId":"cri-…",
  "extraStorageGiB":40,
  "bucket":"huahuo-ai-assets-test",
  "keyPrefix":"huahuo"
}
```

上例网络/ACR ID 是占位，须替换；CPU 节点留空。保留原资格检查与精确缺货触发，不新增 ECS 分配器，不因权限/余额/超时/健康失败创建 ECI。回退 NoSpot 单 A10、配置顺序多规格、一次创建传多交换机、8000/TCP、1GiB shm、内网镜像、自动缓存；图片前缀是 `<keyPrefix>/resources`。RAM 在 SDK 边界由唯一 AK 环境变量注入，不进入 DB/Redis 配置。实际库存/费用以云请求为准，本轮未作云实测。

ECI checkpoint/归属核对、模糊创建/删除阻断、空闲删除确认及下一轮优先 ECS 沿用既有实现。有 ECI 归属时禁止修改节点配置。回退代码和过往独立实测见 [回退验收](../acceptance/document-parser-eci-fallback.md)、[prod-callback 验收](../acceptance/xberg-a10-prod-callback.md)，它们不代表当前 CPU 或本轮多节点已上云验收。
