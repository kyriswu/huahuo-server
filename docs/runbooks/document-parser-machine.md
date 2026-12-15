# 处理节点按需运行

文档解析由 `huahuo-doc-parse` 提供。该项目使用 Docling 和 CPU 推理，支持 ARM64 与 AMD64。Server 支持已登记的 CPU ECS 和按任务管理的 ACK CPU 节点池。 [解析服务源码](https://github.com/kyriswu/huahuo-doc-parse/blob/main/README.md)

## ACK CPU 按任务申请和回收

测试环境可将 Docling 和 FunASR 部署在同一个按量 ACK 节点池。两份 Deployment 填入同一个节点池 ID，各自保留 Service 和并发配置。Worker 沿用现有 RAM 身份，通过 ACK 的 VPC endpoint 调用 `DescribeClusterNodePoolDetail`、`ModifyClusterNodePool`，让物理节点数在 0 和 1 之间切换。 [共享部署配置](../../deploy/k8s/README.md#测试-cpu-服务共用单节点)

在各 Server 角色注入同一环境的基础 `PROCESSING_NODE_DOCUMENT_ACK_*` 配置，启用 `PROCESSING_NODE_DOCUMENT_ACK_ENABLED=true`。在公共配置里关闭云控制，仅由内网 Worker 覆盖为 `PROCESSING_NODES_CLOUD_CONTROL_ENABLED=true`。文档地址为 `http://docling-cpu.ns-applications.svc.cluster.local:8000`，`PROCESSING_NODE_DOCUMENT_ACK_STARTUP_SECONDS` 默认 900 秒，`PROCESSING_NODE_DOCUMENT_ACK_CONCURRENCY` 默认 2，与 Docling 的 `DOCLING_MAX_ACTIVE_JOBS` 一致。共池模式中，`PROCESSING_NODE_DOCUMENT_ACK_IDLE_SECONDS` 为两种任务共用的空闲窗口，默认 300 秒。 [环境示例](../../deploy/k8s/config/common.env.example)

Docling CPU 镜像可在测试和生产复用。同一版本从各环境可访问的 ACR 内网地址按摘要部署。

| 配置位置 | 随环境注入的值 |
| --- | --- |
| 本环境的 `docling-cpu-runtime` Secret | 独立的 OSS 桶与授权、OSS 地域和内网地址、图片写入前缀、本环境的私网回调主机名。Docling 前缀与本环境 Server 的前缀加 `/resources` 对齐。使用临时凭据时一并注入 `ALIYUN_RAM_SECURITY_TOKEN`。缺少必填 Secret 键时 Kubernetes 不启动容器。 |
| Docling Deployment | 集群、命名空间、节点池和镜像内网拉取地址按部署目标选定。CPU、内存以及 `DOCLING_WORKERS`、`DOCLING_THREADS`、`DOCLING_MAX_ACTIVE_JOBS`、`DOCLING_STARTUP_TIMEOUT_SECONDS` 按节点规格在部署时配置。 |
| 内网 Server Worker | 调度目标使用本环境 Docling Service；回调使用本环境 Server 的私网 `API_SERVICE_BASE_URL`，主机名与 Docling 的回调白名单对齐。启用 ACK 调度时，地域、集群、节点池、并发和启停时限在 Worker 的部署配置中填写。 |

文件大小、请求大小、最大页数和图片上传并发已有可选环境参数。使用现有默认值，只有业务文件限制或实际吞吐要求改变时调整。模型、字体和解析逻辑随镜像一起发布。 [运行参数模板](../../deploy/k8s/config/docling-cpu-runtime.env.example) · [部署清单](../../deploy/k8s/docling-cpu.yaml)

Docling 使用单副本和 `Recreate`，`/ready` 通过后接收任务。以 ClusterIP 提供解析接口，保留针对同命名空间 Server Worker 和 Admin 的 NetworkPolicy。App 通过原业务 API 提交任务，由内网 Worker 调度。生产 Server 当前走已登记的文档处理节点，ACK 文档调度目前在测试环境启用。

API 创建需要文档解析的业务任务时，在同一事务登记目标节点。Worker 每轮协调都能看到尚未领取的任务。领取后，节点分配记录在同一事务接替排队标记。等待扩容和模型就绪期间，解析任务让出 Worker 执行槽。远端 `/extract-async` 受理后，任务继续由原服务回调或查询。提交、解析、结果领取、取消确认和结果未知的请求都持有占用。共享池同时核对语音任务和文档分配，两边占用均清空且空闲窗口结束后才申请缩容，ACK 回读归零后显示「待命」。文档解析和语音转写可在「运行配置 → 处理节点」查看各自的队列和节点状态。

切换部署前等原服务的在途解析和结果领取完成，保留旧节点直到已有任务结算。替换文档池、Service 地址、并发或镜像前，先排空旧 Docling 任务并等节点池回到零。管理后台试用也占用解析节点。试用进程异常退出且远端结果未知时，需核实远端终态才能释放该次占用。

业务文档在队满时沿用原任务等待。Worker 写入向 Docling 提交的意图时才将该分配计为在途。确认尚未提交的取消、超时和最终失败会结清分配。一份结果未知的任务占用一个名额，其他名额继续服从节点并发限制。

等待实例和解析服务就绪时每 15 秒续跑。等待名额时每 3 秒续跑，等待队列已满时每 10 秒续跑。调度时间不晚于当前阶段的截止时间。启动预算取处理节点的 `startupSeconds`，排队预算取 `queueSeconds`，已提交请求使用原有回调截止时间。聊天 PDF 在取得名额后校验文件头，提交和保存解析内容前复核会话及附件。

上层业务已结束时，Worker 按原解析请求结算。在本地确认尚未提交时立即释放。已提交且仍无终态时最多发一次取消，按原回调或状态查询确认，截止时间到达后收尾。业务已失效的回调只保留结算信息，释放后由 ACK 的现有空闲窗口决定何时缩容。

已受理任务沿用回调截止时间。Worker 优先处理已经落库的有效回调。持续查不到远端任务，或提交结果未知且等到截止仍无回调时，本次任务以 `DOCUMENT_EXTRACTION_TIMEOUT` 失败。用户已请求取消的任务按取消结算。超时释放服务端名额，远端可能短时继续运行，迟到回调只确认收件。Scheduler 通过原任务唤醒到期请求。 [调度回归](../../tests/integration/document-extraction.test.ts)

升级前核对旧版本残留的分配时，按请求 ID 查 `processing_node_assignments` 和对应任务。旧任务处于失败或取消、`external_state` 为 `none`，且解码后的 `bound` 与分配指向同一请求，才属于可定向结算的未提交分配。其余占用按已有回调及远端状态核实。

### 第二台 ACK CPU 节点

测试环境可在同一个 ACK 集群添加一个独立的手动伸缩节点池。使用与共享 CPU 池相同规格的按量节点，期望节点数初始化为 0，关闭 ACK 自动伸缩。添加 `huahuo.io/compute=docling-elastic:NoSchedule` 污点。两个池各自的期望节点数为 0 或 1，弹性池只运行 Docling 计算负载。 [ACK 手动伸缩](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-modifyclusternodepool)

使用 `python3 deploy/k8s/render-docling-cpu-elastic.py --primary-pool <共享池ID> --elastic-pool <弹性池ID>` 生成弹性 Deployment、Service 和 NetworkPolicy。核对测试 context、目标池和 Secret 后先做服务端 dry run，再独立应用生成的清单。每个 Deployment 只有一个副本，使用独立的节点池选择器和 Service。Docling Pod 之间的硬性反亲和规则额外约束同机部署。两边复用同一镜像、每个 Pod 的两份文档并发配置和运行 Secret。 [部署模板](../../deploy/k8s/docling-cpu.yaml)

先让旧 Worker 中尚未提交的分配排空，再切换运行配置。弹性池 ID、Service 和节点上限在 [Worker 配置](../../deploy/k8s/config/worker.env.example) 设置。部署弹性 Docling 后，将 `PROCESSING_NODE_DOCUMENT_ACK_MAX_NODES` 从默认的 1 调到 2。Worker 在既有队列里读取已落库的文件大小，小于等于 1 MiB 估 30 秒，大于 1 MiB 到 10 MiB 估 60 秒，超过 10 MiB 估 120 秒。没有大小时估 60 秒。预计耗时以秒写入现有分配快照，实际占用可用同条记录的 `settled_at - created_at` 复核。

模型按队列顺序算队尾何时能开始。第二台默认预留 180 秒用于申请、拉镜像和预热，能让队尾提前至少 30 秒才申请。基础 Pod 就绪且两个名额已占满时，最老文档如果实际已等过启动预算，也可触发一次申请。每座池使用现有协调锁复核云端状态。申请未确认期间保持原队列，失败申请按启动估算间隔冷却。ACK 结束调整后仍因资源不足停在期望一台、实际零台时，Worker 在启动超时且重新确认无任务需要该节点后撤销申请。

Worker 只在目标服务就绪且有空位时领取公共队列头部的任务，优先使用共享节点。领取、分配快照与清除待分配标记在同一事务完成。已提交任务的查询、取消和结果仍使用接单服务。取消、未知请求、结果领取均沿用既有截止时间和结算逻辑。弹性池空闲满 5 分钟且分配已结算后先释放，ACK 回读归零之后共享池才符合回收条件。需要停止使用第二台时，先将上限设回 1 并保留两个池的配置，等弹性池实际归零后再撤配置。

本地集成使用隔离的 PostgreSQL 和 Redis 验证短队列只用一台、两台服务的四个名额、原端点取消及取结果、弹性节点先释放。弹性 Deployment、Service 和 NetworkPolicy 已通过测试 ACK 的服务端 dry-run。云端验收时用同一批真实文档比较单节点和双节点的排队及整批完成时间。核对两个 Docling 的 `spec.nodeName` 不同，并用节点和 Pod 的 CPU 使用率对照吞吐。Worker 的 `document.elastic.ack.resize_requested`、`node_allocated`、`ready` 记录申请、ACK 首次可见节点和服务就绪。缩容以弹性池的期望与实际节点数均为 0 为准。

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
