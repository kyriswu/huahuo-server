# 花火 Server 测试集群部署

使用仓库现有 Dockerfile 构建一次 Server 镜像。API、Worker、Scheduler、Admin 各自运行一个 Deployment，迁移使用同一镜像的一次性 Job。每个常驻角色初始一副本。日常本地开发直接运行角色源码，Compose 可选提供数据库和 Redis。 [本地开发](../../docs/runbooks/local-development.md#直接运行源码)

测试和正式环境使用各自的 Kubernetes 集群。两个集群都用 `ns-applications` 部署业务服务，后续用 `ns-monitoring` 部署 Prometheus 和 Grafana。Agent 有独立镜像和发布流程，接入 Kubernetes 时在对应的 GitHub Environment 中设置 `AGENT_K8S_NAMESPACE=ns-applications`。

测试发布入口和宿主配置见 [ACK 发布 Workflow](test-workflow.md)。

## 在测试 ECS 上构建并推送

在已取得目标仓库推送权限的测试 ECS 上运行。Docker CLI 使用该 ACR VPC 域名的现有登录和持久 Buildx builder。确认 K8s 节点的 `kubernetes.io/arch` 与构建平台一致。脚本默认使用 builder 的原生平台。如需指定，第三个参数可以传 `linux/amd64` 或 `linux/arm64`。

从 Server Git 工作区用 Bash 执行。使用已通过现有测试 CI 的完整提交 SHA。命令从该提交归档构建，输出供 Kubernetes 使用的 OCI digest 引用。

```bash
set -euo pipefail
TEST_SHA='填入已通过 CI 的完整 test SHA'
ACR_REPOSITORY='填入已授权的 ACR VPC 域名/命名空间/huahuo-server'
IMAGE=$(bash deploy/k8s/build-and-push.sh "$TEST_SHA" "$ACR_REPOSITORY")
```

GitHub Actions 继续从受保护的 `main` 用现有 OIDC 调用固定云助手命令，只把校验后的 SHA 交给测试 ECS。仓库外的宿主执行器需要接入上面的构建步骤并记录 digest，然后按下面的步骤发布。现有五阶段结果、发布计划、配置检查、迁移验收和认证冒烟是接入契约。Server 和 Agent 同机打包时，宿主应为构建与推送共用一把锁，沿用各自的业务发布锁。 [测试发布接口](../../docs/runbooks/test-server-release.md) · [标准发布](../../docs/runbooks/standard-release.md) · [ACR 私网访问](https://help.aliyun.com/zh/acr/user-guide/configure-access-over-vpcs)

合入分支前按现有发布控制流程审查。当前自动入口会把未识别的 `deploy/` 路径视作需要发布计划的变化。若这次仅合入部署配置，应先从受保护的 `main` 审查对应触发规则。实际迁移仍以测试机最近一次成功发布为基准。

## 首次准备集群

以下命令在持有测试集群权限的 Bash 会话执行。测试 ACK 使用托管 ACR 免密组件，将 `watchNamespace` 设为 `ns-applications`，为 `sa-huahuo-server` 和 `sa-huahuo-admin-pod-reader` 配置镜像拉取，并在 `AcrInstanceInfo` 中配置镜像使用的 ACR 实例和 VPC 域名。组件通过只读 RAM 权限获取并轮换拉取凭据。确认 ServiceAccount 出现 `imagePullSecrets` 后再做镜像冒烟。真实应用配置由已授权环境提供，放在仓库外。 [ACK 免密拉取](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/non-secret-pulling-container-image)

```bash
TEST_CONTEXT='填入测试集群 context'
CONFIG_DIR='填入已审配置文件所在绝对路径'
K=(kubectl --context "$TEST_CONTEXT" --namespace ns-applications)
ROOT=deploy/k8s

"${K[@]}" get nodes -L kubernetes.io/arch
"${K[@]}" apply -f "$ROOT/manifests/namespace.yaml"
"${K[@]}" apply -f "$ROOT/manifests/service-account.yaml"
"${K[@]}" apply -f "$ROOT/manifests/admin-pod-reader.yaml"
"${K[@]}" get serviceaccount sa-huahuo-server -o jsonpath='{.imagePullSecrets[*].name}{"\n"}'

"${K[@]}" apply -f "$ROOT/manifests/network-policy.yaml" -f "$ROOT/manifests/api-service.yaml" -f "$ROOT/manifests/admin-service.yaml"
"${K[@]}" create configmap huahuo-config --from-env-file="$CONFIG_DIR/common.env" \
  --dry-run=client -o yaml | "${K[@]}" apply --server-side -f -
"${K[@]}" create secret generic huahuo-redis --from-env-file="$CONFIG_DIR/redis.env" \
  --dry-run=client -o yaml | "${K[@]}" apply --server-side -f -
"${K[@]}" create secret generic huahuo-db-runtime --from-env-file="$CONFIG_DIR/db-runtime.env" \
  --dry-run=client -o yaml | "${K[@]}" apply --server-side -f -
for role in api worker scheduler admin migrate; do
  "${K[@]}" create secret generic "huahuo-$role-env" --from-env-file="$CONFIG_DIR/$role.env" \
    --dry-run=client -o yaml | "${K[@]}" apply --server-side -f -
done
```

- 配置键参考 [示例](config)。先使用隔离的 PostgreSQL、Redis 前缀和对象存储路径做验证。接管现有测试环境时，核对实际 PostgreSQL、Redis 队列地址和前缀、JWT 密钥、对象存储 Bucket 与前缀，以及外部依赖。API 与 Worker 共用 API Secret 中的 `APP_TOKEN_SECRET`。API 与 Worker 应使用现有的 OSS 或其他已验证的共享对象存储。若旧环境用 Compose 本地文件卷，先迁移并验证历史对象可读。
- `common.env` 适合放非敏感的通用配置。API、Worker、Scheduler 和 Admin 从 `Secret/huahuo-db-runtime` 读取 `huahuo_normal` 的 `DATABASE_URL`，各角色的业务凭据放各自的 Secret。迁移 Job 在 `migrate.env` 中使用 `huahuo_migrator` 的 `DATABASE_URL`，并独立设置语句、连接和锁超时。
- 自动纲要使用公共 ConfigMap 中与 API 相同的 `HUAHUO_AGENT_BASE_URL`。现有 ACK 发布器只更新镜像；首次发布此功能时，在新版 Worker 就绪后，将其 Deployment 的 `spec.template.metadata.labels["huahuo.io/agent-trusted"]` 设为字符串 `"true"` 并等待滚动更新完成。该标签对应 Agent 的入站策略。确认实际 Worker Pod 带有标签后，再验收录音自动纲要。新装环境的 Worker 清单已包含此标签。
- 使用私有 RDS CA 时，用 `huahuo-db-ca` ConfigMap 在各 Pod 挂载 `/app/certs/ca.pem`，并在相关配置中指定此路径。ENV 更新会在新 Pod 创建时生效。
- API Service 默认 `ClusterIP`。如果宿主需要用节点私网 IP 回源，先限定 NodePort 只接受可信入口来源，并从实际宿主验证访问边界，再启用下面的补丁。多节点或宿主在节点外时，以实际 CNI 与安全组配置验证来源识别。
- Admin 通过独立的 `ClusterIP` Service `huahuo-admin:3000` 提供私有回源。以私有入口的实际探活结果确认可达性，也可用获授权的本地 `kubectl port-forward deployment/huahuo-admin 3001:3000` 访问。跨集群切换时，回源按目标集群的 Service 地址核对。

```bash
"${K[@]}" patch service huahuo-api --type=merge --patch-file "$ROOT/api-nodeport.patch.yaml"
```

启用 NodePort 后，后续的业务发布只更新工作负载。已有集群资源、命名空间或 ServiceAccount 时，先核对现有配置再应用一次性准备命令。

## 测试环境声纹配置

API 和 Worker 在各自测试 Deployment 中配置相同的两个地址、匹配阈值、分差和自动识别开关。测试联调初值为 0.50 和 0.05。两个 Deployment 都从 `huahuo-voiceprint/VOICEPRINT_API_TOKEN` 读取模型凭据，从 `huahuo-api-env/MILVUS_TOKEN` 读取现有资产搜索凭据，并以 `ZILLIZ_TOKEN` 注入声纹客户端。启用前核对该 Zilliz 身份在目标实例的 `default.speaker_voiceprint` 集合具有声纹所需的查询、写入和删除权限。

已有测试环境首次接入时，在上文的测试 context 下执行以下 Bash 命令。普通发布保留现有 Pod 配置，只替换镜像。这里从仓库清单提取声纹配置和 Secret 引用，按容器名和变量名合并到现有 Deployment，依次等待 Worker 和 API 就绪。

```bash
set -euo pipefail
K=(kubectl --context "${TEST_CONTEXT:?请指定测试集群 context}" --namespace ns-applications)
ROOT=deploy/k8s/manifests
for role in worker api; do
  patch=$("${K[@]}" create --dry-run=client -f "$ROOT/$role.yaml" -o json |
    jq -ce --arg role "$role" '
      .spec.template.spec.containers[] | select(.name == $role)
      | [.env[] | select(.name | test("^(VOICEPRINT_|ZILLIZ_)")) | if .valueFrom then . + {value: null} else . + {valueFrom: null} end] as $env
      | select(($env | length) == 7)
      | {spec:{template:{spec:{containers:[{name:$role,env:$env}]}}}}')
  "${K[@]}" patch deployment "huahuo-$role" --type=strategic -p "$patch"
  "${K[@]}" rollout status "deployment/huahuo-$role" --timeout=70m
done
```

后续调整阈值或开关时，更新两个 Deployment 清单并再次执行上面的命令。用测试账号完成一次声纹录入，并用同一人的另一段录音验收匹配。

## 文档解析 Pod 的后台视图

Admin 通过独立 ServiceAccount 读取当前命名空间的 Pod 列表和单个 Pod 的用量指标。接口返回 Docling StatefulSet 的 Pod 实际节点池、状态和资源，并兼容切换期间的旧工作负载。Metrics API 没有数据时，页面仍显示调度状态、申请量和上限。

已有集群首次启用时，先把 Admin Deployment 的 ServiceAccount 和卷配置同步到受保护的 `main` 发布入口。该入口会用自己的清单核对实际 ServiceAccount。应用 `manifests/admin-pod-reader.yaml` 并为新 ServiceAccount 配好已有的 ACR 镜像拉取权限后，合并 ServiceAccount 和投射卷到现有 Admin Deployment。操作保留实际镜像及其他配置，完成后再触发仅换镜像的发布。

```bash
K=(kubectl --context "${TEST_CONTEXT:?请指定测试集群 context}" --namespace ns-applications)
ROOT=deploy/k8s/manifests
patch=$("${K[@]}" create --dry-run=client -f "$ROOT/admin.yaml" -o json | jq -ce '
  .spec.template.spec as $spec
  | {spec:{template:{spec:{
      serviceAccountName:$spec.serviceAccountName,
      volumes:[$spec.volumes[] | select(.name=="document-pod-reader")],
      containers:[{name:"admin",volumeMounts:[
        $spec.containers[] | select(.name=="admin") | .volumeMounts[] | select(.name=="document-pod-reader")
      ]}]
    }}}}')
"${K[@]}" patch deployment huahuo-admin --type=strategic -p "$patch"
"${K[@]}" rollout status deployment/huahuo-admin --timeout=70m
```

## Kubernetes 运维看板

管理后台的「运维 / Kubernetes 运维」仅供超级管理员使用。页面显示后台配置的应用环境，使用当前 Admin Pod 所在集群的 Kubernetes API 与现有投射令牌。当前服务、节点及运行中 Pod 每 5 秒从集群刷新一次，新加入或退出集群的节点随快照更新；历史终态 Pod 每分钟刷新一次。没有打开看板时，不额外定时扫描集群。日志支持按容器读取最近 300 行以及上一次容器日志。

上线前在对应的 ACK 集群应用更新后的 `manifests/admin-pod-reader.yaml`，沿用已有 Admin ServiceAccount 和投射令牌。默认权限为两个业务命名空间 `ns-applications`、`ns-monitoring` 的工作负载、Pod 与日志读取，以及只读节点列表。确保两个命名空间存在。管理后台不会将 ServiceAccount 凭据交给浏览器。

默认处于只读模式。后续经环境负责人确认后单独应用 `manifests/admin-dashboard-operator.yaml` 并配置 Admin 的 `ADMIN_KUBERNETES_OPERATIONS_ENABLED=true`，才开放运维菜单及写接口。看板支持按现有控制器更新策略重启，以及将符合条件的单副本无状态 Deployment 通过滚动更新固定到目标节点。迁移保留原有节点选择约束并检查目标节点就绪、压力及污点；实际调度由 Kubernetes 完成，后续清单发布可能覆盖看板设置的节点固定配置。可以在看板解除由看板设置的固定配置。涉及持久卷、固定节点或可能先停止旧实例的迁移，需按对应服务清单独立处理。

测试环境经授权后可单独应用 `manifests/admin-dashboard-terminal.yaml`，允许现有 Admin ServiceAccount 在两个业务命名空间执行 `pods/exec`。后台实时检查这些权限，只向超级管理员展示运行中容器的交互式 Shell 入口，支持 `/bin/sh` 和 `/bin/bash`。会话与当前管理员登录绑定，最长 30 分钟，断开浏览器或服务退出时关闭，并记录打开和结束事件。终端不记录命令及输出内容，生产环境终端功能关闭。

历史 Pod 默认保留。管理员可以选择清理处于终态、原因为 `Evicted` 的 Pod，操作使用 UID 和资源版本约束，并在 `admin_audit_events` 记录请求、对象及驱逐原因。服务、日志和历史记录缺少集群权限或无法连接时，页面显示不可用状态。上线验收请先核对只读状态、日志和权限，再选择已授权的测试工作负载验证重启、迁移及历史清理。

## 测试 CPU 节点池

测试集群为 Docling 和 FunASR 各配置一个独立按量 CPU 池。Worker 按各自队列更新期望值。Docling 池为 0–5 台，FunASR 池为 0–1 台。ACK 自身的自动伸缩关闭。空闲窗口默认 300 秒，归零时 Pod 等待节点调度。

| 配置位置 | 部署值 |
| --- | --- |
| FunASR | `nodepool-funasr-elastic` 的 ID 填入 Deployment 的节点选择器及 `FUNASR_ACK_NODE_POOL_ID`。沿用 `huahuo.io/compute=funasr-cpu:NoSchedule`。ACK CPU 直连和 ACS 回退使用同一个内网 Service。 |
| Docling | `nodepool-docling-elastic` 的 ID 填入 `PROCESSING_NODE_DOCUMENT_ACK_POOL_ID`，同时传给 `render-docling-cpu.py --node-pool`。一个 StatefulSet 通过 Headless Service 提供五个固定 Pod 地址，写入 `PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS`。每台 Node 最多承载一个 Docling Pod。 |

部署前核对 Worker 已有 RAM 身份有两座池的查询和伸缩权限。测试时分别从零提交音频和文档，验证各自独立启动。 [FunASR 清单](funasr-cpu.yaml) · [Worker 配置](config/worker.env.example) · [Docling 部署](../../docs/runbooks/document-parser-machine.md)

### 2026-12-02 共享节点试跑记录

2026-12-02 的测试 ACK 隔离验收确认两个试跑 Pod 都调度到同一台节点。FunASR 单路从 Pod 创建到就绪 85 秒，容器启动到就绪 44 秒。用重复的公开音频片段生成 356.7 秒样例，提交到领取并 ACK 共 38.14 秒，容器内存峰值 3.62 GiB，ACK 后再次查询返回 410。测试 ACR 缺少清单中的 Docling 仓库，现有 `huahuo/huahuo-doc-parse` 仓库无镜像，双服务同时运行的验收等待发布可拉取的 Docling 镜像。试跑资源已清理，测试节点池保持一台。

同日，Docling 镜像发布至测试 ACR 后完成双服务复验。两个 Pod 调度到同一台节点，实际 Pod 配置均无 CPU limit，就绪过程无重启。FunASR 命中节点镜像缓存，Docling 从 ACR 拉取后启动。两个请求并行执行，以下耗时从开始请求到领取结果，FunASR 另包含 ACK 和回查。

| 服务 | Pod 创建到就绪 | 并行请求耗时 | 容器内存峰值 |
| --- | ---: | ---: | ---: |
| Docling · 48 页合成 PDF | 45 秒 | 21.14 秒 | 7.34 GiB |
| FunASR · 356.7 秒样例音频 | 45 秒 | 43.19 秒 | 3.62 GiB |

Docling 领取到非空解析结果且无文件错误。FunASR `/readyz` 返回一路，ACK 返回 200，再次领取返回 410。试跑使用 Docling 本地存储和临时拉取凭据，验证范围为推理服务。试跑资源已清理，节点池保留一台。

### FunASR 单路 CPU 对照

同一台 `ecs.c7a.8xlarge`（AMD64）使用同一 FunASR 镜像和 356.7 秒重复样例，Pod 就绪后在回环地址提交单任务、领取并 ACK。4 线程默认批量重测为 38.10 秒。较小批量的 4 线程试跑中，模型处理约 37.1–37.4 秒，上传到受理不足 0.03 秒。两组较小批量均返回正文、时间戳、150 个说话人分段和一个说话人，正文摘要与默认配置一致。这些数字覆盖合成样例与隔离推理链路。

| 每路线程 | `BATCH_SIZE_S` | 请求到领取和 ACK |
| ---: | ---: | --- |
| 2 | 120 | 50.12、50.15 秒 |
| 4 | 120 | 38.10 秒 |
| 4 | 30 | 38.09、38.10 秒 |
| 4 | 60 | 38.10、38.10 秒 |
| 6 | 120 | 中断，退出码 137 |
| 8 | 120 | 两次中断，退出码 137 |
| 8 | 30 | 中断，退出码 137 |
| 12 | 120 | 中断，退出码 137 |

该轮 AMD64 基线使用单路 4 线程和默认批量。本次未确认退出码 137 的底层原因。试跑资源已清理，节点池保持一台。

测试 ACR 已核对同一 FunASR 提交 `66915ba` 的 ARM64 镜像摘要 `sha256:b999df40f0df2fdccea96db10212dbd547e1472ab05a16fc515e04eda851d123`。Docling 固定摘要包含 AMD64 和 ARM64。此前倚天实测按用户回忆为 1 小时录音 3–5 分钟，本次只在 AMD64 复测，缺少同一音频与规格的跨架构对照。

### FunASR `2318ecb` 共机复测

2026-12-02 在同一台 32 核、64 GiB AMD64 节点复测。FunASR 使用清单中的 `sha256:c97977df9bf1b693c22210754a94a337de95a0c7ea1849d9055b53b47f51de51`。输入沿用 356.7 秒音频样例和 48 页合成 PDF。每种条件运行一次，表中任务耗时从提交计到领取结果，FunASR 另包含 ACK 和回查。 [FunASR 上游改动](https://github.com/kyriswu/huahuo-funasr/commit/2318ecb)

| 条件 | FunASR 请求耗时 | Docling 请求耗时 | FunASR / Docling 容器内存峰值 |
| --- | ---: | ---: | ---: |
| 单独运行，固定 1 路 | 38.12 秒 | — | 3.62 GiB / — |
| 共机，首路就绪后并行提交 | 92.39 秒 | 20.13 秒 | 10.49 / 7.25 GiB |
| 共机，4 路全部就绪后并行提交 | 42.22 秒 | 21.17 秒 | 10.29 / 7.36 GiB |

单路从 ACR 拉取新镜像，Pod 创建到就绪 75 秒，容器启动到就绪 36 秒。共机两轮均由 `/readyz` 观测到 `1 → 2 → 3 → 4`，首路从 Pod 创建算约 33–34 秒，4 路全部就绪约 107–111 秒。两轮 Kubernetes FunASR Pod Ready 均为 45 秒，Docling 均为 26 秒。首轮共机在只就绪一路时接单，模型处理 89.56 秒。第二轮共机在 4 路全部就绪后接单，模型处理 41.84 秒。

所有转写均完成领取、ACK 和 410 回查，Docling 返回非空解析结果且无文件错误。两个工作负载均无重启。测试使用隔离 Pod、回环请求和 Docling 本地存储模式，业务 Worker 与 OSS 不在这轮验收范围内。试跑资源已清理，节点池保持一台。

### 2026-12-02 测试 ACK 业务服务发布验收

Node01 的发布记录与候选构建记录均指向 `test` 提交 `0039337` 和 Server 镜像 `sha256:9db41cd350277d991fe9251008b51d3a8eec8b75cb8c985048aebc08358a868e`。API、Worker、Scheduler、Admin 各有一个就绪 Pod。四个角色均已加载文档 ACK 配置，只有 Worker 启用云控制。FunASR 和 Docling 使用同一测试节点池，回调地址配置为业务 API 的集群内 Service。

本轮从零台节点开始。以下时间均为北京时间，累计耗时从 Worker 在 20:36:53.989 发起扩容算起。

| 观测点 | 距扩容请求 |
| --- | ---: |
| Kubernetes 节点 Ready | 约 62 秒 |
| Worker 探测到 Docling 就绪 | 149.228 秒 |
| Worker 探测到 FunASR 第一路就绪 | 159.201 秒 |
| 356.7 秒样例音频完成结果确认 | 253.588 秒 |

FunASR 的 `/readyz` 容量从 1 路增至 2 路，再增至 4 路，PostgreSQL 中的调度容量随之更新为 4。Worker 使用上游报告的容量，Docling 的提交上限为 2。本轮通过查询领取转写结果并发送 ACK。音频从上传到 ACK 用时 91.9 秒，其中模型处理 89.436 秒。20:41:07.577 结果 ACK 返回 200，再次查询返回 410。

两份小 PDF 均返回预期正文。第一份与音频任务并行。两类任务确认后，20:41:08.166 首次进入空闲窗口。窗口内提交第二份 PDF 复用了同一节点并取消倒计时，20:41:17.621 确认文档结果，20:41:17.977 重新开始计时。

最后一次连续空闲 300.568 秒后，Worker 在 20:46:18.545 请求缩容。ACK 在 20:46:22.387 接受请求。20:47:38.557 首次观察到期望和实际节点数均为 0，20:47:53.802 再次确认节点池状态为 `active`、节点数为 0/0。Worker 日志记录本轮运行时长为 654.934 秒，包含冷启动、推理、空闲等待和节点释放，可用于核对测试账单。

本轮以服务身份执行，覆盖集群内的调度、推理与结果确认。App 用户登录后提交资产的流程仍待验收。

## 已部署后的镜像更新

日常发布以通过 CI 的 Git SHA 构建镜像。新镜像推送 ACR 后，使用返回的 `IMAGE` 更新受影响的 Deployment。配置、Service 和迁移分别随实际变更处理。完成既有预检后，若这次仅有兼容的 API 变更，测试实例可直接更新 API 镜像并检查滚动结果。

```bash
"${K[@]}" set image deployment/huahuo-api api="$IMAGE"
"${K[@]}" rollout status deployment/huahuo-api --timeout=65m
```

随后通过现有测试入口验收并记录该角色的 digest。涉及任务格式或多个角色时，执行下方完整交接流程。

## 从镜像到 Pod

先验证 ACR 拉取和镜像的五个 Node 入口。这个短时 Pod 只读取镜像内文件，不加载业务配置。

```bash
"${K[@]}" run "huahuo-image-check-${TEST_SHA:0:12}" --image="$IMAGE" \
  --image-pull-policy=Always --restart=Never --attach --rm --pod-running-timeout=5m \
  --overrides='{"apiVersion":"v1","spec":{"serviceAccountName":"sa-huahuo-server","automountServiceAccountToken":false}}' \
  --command -- node -e 'const fs = require("node:fs"); for (const role of ["api-server","worker","scheduler","admin","migrate"]) fs.accessSync("dist/entrypoints/" + role + ".js")'
```

渲染器要求 `仓库@sha256:…`。在每个角色正式应用前，可先用 `apply --dry-run=server` 验证 Deployment，迁移 Job 用 `create --dry-run=server` 验证。ACK 的迁移 Job 在既有迁移完成后，将迁移 SQL 显式授给应用角色的对象权限合并授给共享运行账号，迁移历史表只授予查询权。

下面是五阶段发布中的 Kubernetes 操作。接管共享测试环境时，写库前先按现有标准，用同一个镜像 digest、同一份待发布配置逐角色执行 `release-gate config`、用迁移角色执行 `db-preflight`，并核对清单的兼容判断与必要外部检查。宿主可以拉取该 digest 后复用原角色门禁。首次建库或有经审查的待执行迁移时运行 Job。迁移完成或确认没有待执行 SQL 后，完成各角色的 `db-verify` 和业务角色的 `runtime` 检查，再启动或更新业务 Pod。 [现有发布门禁](../../docs/runbooks/standard-release.md#固定执行顺序)

```bash
JOB=$(python3 "$ROOT/render.py" migrate --image "$IMAGE" | "${K[@]}" create -f - -o name)
"${K[@]}" wait --for=condition=complete "$JOB" --timeout=16m
"${K[@]}" logs "$JOB"
```

**首次从 Compose 接管共享环境**时，确认旧 Compose Scheduler 已停、旧 Compose Worker 已停止领取并完成排空，再启用对应的 K8s Deployment。旧 API 可以在协议兼容时继续提供服务，直到新 API 就绪并完成检查。待领取的任务由同一 PG Outbox 和 Redis 队列接续。K8s 里的排空检查只覆盖 K8s Pod，首次切换应同时核对原 Compose 容器状态。

**后续 K8s 发布**时，按清单更新受影响角色。完整发布先更新 Worker。API 提前切换前要确认旧 Worker 已停领、新 Scheduler 已成功扫描且新旧 Schema 和任务格式兼容。

```bash
python3 "$ROOT/render.py" worker --image "$IMAGE" | "${K[@]}" apply -f -
"${K[@]}" rollout status deployment/huahuo-worker --timeout=65m
```

单节点可执行下面的停领检查。多节点发布前先记录旧 Worker Pod，更新后确认这些 Pod 均已自然退出，再继续。

```bash
python3 "$ROOT/wait-worker-handoff.py" --context "$TEST_CONTEXT" --image "$IMAGE" --timeout 300
```

Worker 交接通过后依次更新以下角色。

```bash
python3 "$ROOT/render.py" scheduler --image "$IMAGE" | "${K[@]}" apply -f -
"${K[@]}" rollout status deployment/huahuo-scheduler --timeout=65m

python3 "$ROOT/render.py" api --image "$IMAGE" | "${K[@]}" apply -f -
"${K[@]}" rollout status deployment/huahuo-api --timeout=65m

python3 "$ROOT/render.py" admin --image "$IMAGE" | "${K[@]}" apply -f -
"${K[@]}" rollout status deployment/huahuo-admin --timeout=65m
```

Worker 使用滚动更新，Scheduler 使用单副本 `Recreate`。Worker 收到 SIGTERM 后停止领新任务，继续为在途步骤续租。应用按数据库里的排空预算退出，各角色保留 3,630 秒的 Kubernetes 终止保护上限。单节点应预留新旧 Pod 重叠的资源。若资源只够单份，应安排维护窗口，在旧实例自然退出后再启动新版。最后通过现有测试入口检查未授权访问、已授权读取、SSE 和一条有界任务。回退前核对当前数据与任务格式，使用上一次已验证的镜像和配置，并保留已提交的数据库迁移。
