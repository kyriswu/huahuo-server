# 处理节点按需运行

文档解析由 `huahuo-doc-parse` 提供。该项目使用 Docling 和 CPU 推理，支持 ARM64 与 AMD64。Server 支持已登记的 CPU ECS 和按任务管理的 ACK CPU 节点池。 [解析服务源码](https://github.com/kyriswu/huahuo-doc-parse/blob/main/README.md)

## ACK CPU 按任务申请和回收

测试环境可将 Docling 和 FunASR 部署在同一个按量 ACK 节点池。两份 Deployment 填入同一个节点池 ID，各自保留 Service 和并发配置。Worker 沿用现有 RAM 身份调用 `DescribeClusterNodePoolDetail`、`ModifyClusterNodePool`，让物理节点数在 0 和 1 之间切换。 [共享部署配置](../../deploy/k8s/README.md#测试-cpu-服务共用单节点)

在各 Server 角色使用同一份 `PROCESSING_NODE_DOCUMENT_ACK_*` 配置，开启 `PROCESSING_NODE_DOCUMENT_ACK_ENABLED=true` 和 `PROCESSING_NODES_CLOUD_CONTROL_ENABLED=true`。文档地址为 `http://docling-cpu.ns-applications.svc.cluster.local:8000`，`PROCESSING_NODE_DOCUMENT_ACK_STARTUP_SECONDS` 默认 900 秒，`PROCESSING_NODE_DOCUMENT_ACK_CONCURRENCY` 默认 2，与 Docling 的 `DOCLING_MAX_ACTIVE_JOBS` 一致。共池模式中，`PROCESSING_NODE_DOCUMENT_ACK_IDLE_SECONDS` 为两种任务共用的空闲窗口，默认 300 秒。 [环境示例](../../deploy/k8s/config/common.env.example) · [上游部署与调用](https://github.com/kyriswu/huahuo-doc-parse/blob/main/docs/usage.zh-CN.md)

Docling 采用单副本和 `Recreate`，`/ready` 通过才接收任务。清单引用部署准备的 `docling-cpu-runtime` Secret，其中的 OSS 地址、Bucket、写入前缀和凭据与现有服务约定一致。`DOCLING_CALLBACK_ALLOWED_HOSTS` 包含 Server `API_SERVICE_BASE_URL` 的主机名。通过已有 ACR 身份拉取锁定的多架构镜像。Service 使用 ClusterIP，NetworkPolicy 允许同命名空间的 Server Worker 和 Admin 调用。

API 创建需要文档解析的业务任务时，在同一事务登记目标节点。Worker 每轮协调都能看到尚未领取的任务。领取后，节点分配记录在同一事务接替排队标记。等待扩容和模型就绪期间，解析任务让出 Worker 执行槽。远端 `/extract-async` 受理后，任务继续由原服务回调或查询。提交、解析、结果领取、取消确认和结果未知的请求都持有占用。共享池同时核对语音任务和文档分配，两边占用均清空且空闲窗口结束后才申请缩容，ACK 回读归零后显示「待命」。文档解析和语音转写可在「运行配置 → 处理节点」查看各自的队列和节点状态。

切换部署前等原服务的在途解析和结果领取完成，保留旧节点直到已有任务结算。替换文档池、Service 地址、并发或镜像前，先排空旧 Docling 任务并等节点池回到零。管理后台试用也占用解析节点。试用进程异常退出且远端结果未知时，需核实远端终态才能释放该次占用。

业务文档在队满时沿用原任务等待。Worker 写入向 Docling 提交的意图时才将该分配计为在途。确认尚未提交的取消、超时和最终失败会结清分配。一份结果未知的任务占用一个名额，其他名额继续服从节点并发限制。

等待实例和解析服务就绪时每 15 秒续跑。等待名额时每 3 秒续跑，等待队列已满时每 10 秒续跑。调度时间不晚于当前阶段的截止时间。启动预算取处理节点的 `startupSeconds`，排队预算取 `queueSeconds`，已提交请求使用原有回调截止时间。聊天 PDF 在取得名额后校验文件头，提交和保存解析内容前复核会话及附件。

上层业务已结束时，Worker 按原解析请求结算。在本地确认尚未提交时立即释放。已提交且仍无终态时最多发一次取消，按原回调或状态查询确认，截止时间到达后收尾。业务已失效的回调只保留结算信息，释放后由 ACK 的现有空闲窗口决定何时缩容。

已受理任务沿用回调截止时间。Worker 优先处理已经落库的有效回调。持续查不到远端任务，或提交结果未知且等到截止仍无回调时，本次任务以 `DOCUMENT_EXTRACTION_TIMEOUT` 失败。用户已请求取消的任务按取消结算。超时释放服务端名额，远端可能短时继续运行，迟到回调只确认收件。Scheduler 通过原任务唤醒到期请求。 [调度回归](../../tests/integration/document-extraction.test.ts)

升级前核对旧版本残留的分配时，按请求 ID 查 `processing_node_assignments` 和对应任务。旧任务处于失败或取消、`external_state` 为 `none`，且解码后的 `bound` 与分配指向同一请求，才属于可定向结算的未提交分配。其余占用按已有回调及远端状态核实。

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
