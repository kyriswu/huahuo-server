# 测试 ACK 声纹发布

沿用 Server 的测试 Node01 固定发布命令，唯一输入是 40 位小写 Git SHA。受保护工作流验证 `test` push CI。Node01 的 `run-release.sh` 再核对 CI，从 `main` 当前受保护版本归档整个 `deploy/k8s`，配置已有 Git、ACK context 和 ACR 登录，然后运行 `verify-from-ecs.sh`。声纹分支由这个控制入口分派到同一归档的 `voiceprint/release-from-node01.sh`。部署清单、探针及权限规则都在此目录；应用镜像只从目标 SHA 的 `services/voiceprint` Git 树构建。

| 现有宿主变量 | 用途 |
| --- | --- |
| `HUAHUO_TEST_SOURCE_CHECKOUT` | 有源码读取权限的 Server Git checkout。发布时两次确认 `test` 分支 SHA。 |
| `HUAHUO_TEST_ACK_CONTEXT`、`KUBECONFIG` | Node01 已核验的测试 ACK 上下文与现有发布身份。业务命名空间固定为 `ns-applications`。 |
| `HUAHUO_TEST_BUILD_PLATFORM` | 已安装的测试 runner 固定为 `linux/arm64`；部署前还会核对实际业务节点架构。 |
| `HUAHUO_TEST_ACR_REPOSITORY` | 原有北京 ACR VPC Server 仓库。独立标签为 `voiceprint-<sha>`，Pod 使用不可变的 digest。 |
| `HUAHUO_TEST_ACK_STATE_DIR` | 默认 `/var/lib/huahuo-test-ack`。运行日志、锁与按 SHA/架构记录的 digest 放在 `voiceprint/` 子目录。 |

## 首次准备

需要已获准管理该测试集群的维护者，使用现有运维上下文核实常驻节点池 ID、节点 CPU/内存余量以及本次授权的资源。常规发布身份为 `system:serviceaccount:ns-applications:huahuo-server-test-release`。原有 Role 可读 API/Worker Deployment；本目录只为它增加三个具名资源的 get/patch，日常发布不需要访问集群节点。维护者在受保护 main 的归档中执行以下命令，将 `PERMANENT_POOL_ID` 替换为已核验的实际节点池 ID。单独设置 `HUAHUO_TEST_ACK_CONTEXT` 指向已有运维上下文，并使用该上下文现有的 kubeconfig。

```bash
bash deploy/k8s/voiceprint/bootstrap-from-node01.sh PERMANENT_POOL_ID
```

首次准备用 Node01 已安装的发布 kubeconfig 私下比对测试集群 API endpoint、就绪业务节点的池和架构、测试声纹工作负载与按需音频池的隔离，以及两项现有 ServiceAccount。创建具名 Deployment（零副本）、ClusterIP、NetworkPolicy、专用 Secret，并绑定新增的具名 RBAC。若声纹对象已存在，保留现状。Secret 通过 stdin 初始化，重复执行会保留原值。补充授权在 `rbac.yaml` 中，仅包含 namespaced Role 与绑定。日常会复用首次预置的池；同池换节点无需调整授权。跨池搬迁时，运维者先核对新的实际业务节点再调整 Deployment 的 nodeSelector。

## 日常发布和验收

固定发布身份先核对源码 SHA、API 和 Worker 当前使用的 Server 仓库及宿主配置的目标平台，再在 Node01 独立构建并推送镜像，向 ACR 复核标签与 digest。随后核对声纹具名对象和 RBAC、首次准备预置的常驻池及架构与已构建平台。缺少首次授权时，已验证 digest 会保留在宿主状态目录，并出现在失败回执中；补齐授权后重试会复用同一 digest。部署三种资源前先做服务端 dry-run，按 NetworkPolicy、Service、Deployment 顺序应用；HPA 由 bootstrap 管理。这样不会触发 Server 角色的滚动更新，也不执行数据库迁移。日常发布全程不读写 Secret，不使用 Pod exec、port-forward 或临时 Job。

声纹 Deployment 由 HPA 管理副本，CPU 目标利用率为申请量的 60%，副本范围 1–3。下降前稳定观察 5 分钟。每个 Pod 申请 2 核 CPU、512 MiB 内存，上限 3 核 CPU、1 GiB 内存。镜像运行两个各有独立模型的推理进程，每个进程接收一个请求。HPA 继续沿用已核验的常驻节点池和架构。发布验收核对当前期望副本全部就绪，发布期间保留 HPA 当前副本数。 测试集群滚动更新时最多暂时减少 1 个可用副本，避免额外申请一整份 Pod 的 CPU 和内存。只有 1 个副本时，旧 Pod 先退出，新 Pod 通过就绪检查后服务恢复。

首次启用或修改 HPA 时，维护者在受保护的控制版本生效后，以现有授权上下文重新执行上述 bootstrap。脚本只读核对 CPU resource metrics API，然后创建或更新同名 HPA，并为日常发布身份增加对该 HPA 的具名读取权限。已有 Deployment、Service 和 Secret 保留现状。日常发布先交还旧 Deployment 清单对 `spec.replicas` 的管理，再应用镜像和资源配额。仅首次启动时，先安装已验证的镜像，再将休眠的零副本恢复至 HPA 下限。实际启用后复核 HPA 的 `ScalingActive` 和 CPU 指标。

声纹容器的启动探针从容器本地实际发起 HTTP 请求：`/readyz` 必须返回已加载的 192 维模型，匿名 POST `/v1/embeddings` 必须返回 401 且错误码为 `unauthorized`。Node01 通过具名 GET 等待新 Deployment 的完整就绪和可用状态，复核镜像 digest、节点选择及探针，成功后输出一行 JSON。该检查覆盖容器 HTTP；业务 Worker 经 ClusterIP 发起携带令牌的调用需由接入方另验。

```json
{"version":1,"sha":"<40位提交SHA>","status":"deployed","digest":"sha256:<64位哈希>"}
```

失败回执的 `status` 为 `failed`，`stage` 为 `preflight`、`build`、`authorization` 或 `rollout`。ACR 复核前 `digest` 为 `null`。全部失败以非零状态退出；Node01 私有日志记录已脱敏的同一回执。

### 构建诊断与重试

下列命令适用于有权读取 Node01 私有发布日志的运维会话。在受审控制代码目录中执行，将环境变量 `TEST_SHA` 设为完整业务提交 SHA。

```sh
python3 -I deploy/k8s/voiceprint/classify-build.py previous "${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}/voiceprint" "$TEST_SHA"
```

工具只读同一 SHA 最近一次已结束的构建失败日志，输出 `apt`、`pip`、`python-base`、`model`、`acr-push`、`digest`、`other` 或 `none`。这些值指失败的构建步骤。`other` 表示日志证据不足，`none` 表示没有可归属到该提交的已完成构建失败记录。

从受保护 `main` 手动运行 `Test server release` 会在原 Node01 正常重试该测试分支头。它先查本提交的失败记录。没有记录且本次为纯声纹的两父合并时，再查第一父提交。终态回执中的 `previousBuildSha` 和 `previousBuildReason` 成对给出，当前构建再次失败时另有 `reason`。Dockerfile 明确声明 `ARG VOICEPRINT_BUILD_SOURCE=official` 时，Node01 向该提交传入固定的 `beijing` 构建参数。

本地运行 `python3 -B deploy/k8s/voiceprint/test_release.py` 验证缺部署权限时仍保留已复核的构建结果、幂等发版、首发 RBAC 资源范围与启动探针行为。
