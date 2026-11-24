# 花火 Server 测试 ACK 发布

从通过 CI 的 `test` 提交构建，使用 ACR VPC 地址推送。ACK 用同一个 digest 执行验收 Job，再滚动更新现有 Deployment。结果记录 Git SHA 和镜像 digest。新环境的一次性空库部署使用下文的首发模式。

本分支提供 ACK 部署清单和演练工具。受保护 `main` 的正式发布入口仍在 [PR #57](https://github.com/kyriswu/huahuo-server/pull/57) 审查。

## GitHub Actions

既有 **Server CI** 跑类型检查、Lint、应用编译、单元和契约测试，以及独立的 PostgreSQL、Redis 集成测试。集成任务会从发布清单的基准演练迁移。[Server CI](../../.github/workflows/release-smoke-check.yml) · [集成测试入口](../../scripts/integration.mjs)

[Test server release](../../.github/workflows/test-server-release.yml) 使用受保护的 `main` 上的控制代码，部署通过 CI 的 `test` 提交到测试 ACK。它先检查发布意图和兼容清单，取得 OIDC 临时身份后重新核对提交，再调用一次固定云助手命令并等待部署回执。先完成 Node01 发布权限、固定命令和公网入口验收，再合入工作流。合入后从 `main` 手动运行并核对部署回执，通过后再开启 `test` push CI 后的自动发布。

| 变量 | 对应值 |
| --- | --- |
| `TEST_ACK_BUILDER_INSTANCE_ID` | 北京 Node01 ECS 实例 ID |
| `TEST_ACK_RELEASE_COMMAND_ID` | 该 ECS 的固定发布命令 ID |
| `TEST_ACK_AUTO_RELEASE` | 仓库级变量。手动验收通过后设为 `true`。未设置时只接受手动触发 |

专用 RAM 角色 `huahuo-server-test-release` 使用固定 Node01 和保存命令所需的 `InvokeCommand` 与 `DescribeInvocationResults` 权限。保存命令接收唯一参数 `sha`，从受保护的宿主控制目录执行 `verify-from-ecs.sh "$sha" --rollout`。保存命令上限 85 分钟，Actions 轮询上限 87 分钟，STS 会话上限 90 分钟。构建或预检耗时过长、剩余时间不足时，执行器在更新 Deployment 前停止。提交结果不确定或轮询失败时，先查云助手调用和构建机日志。

## 内网构建 ECS

构建机使用既有的 Git 读权限、Git、Docker/Buildx、jq、Python 3、kubectl 和 flock。Docker 凭据使用已有的 ACR VPC 仓库推送权限。宿主固定命令从受保护的控制版本执行 [verify-from-ecs.sh](verify-from-ecs.sh)，并使用以下宿主配置。

| 变量 | 对应值 |
| --- | --- |
| `HUAHUO_TEST_SOURCE_CHECKOUT` | Server 的专用 Git checkout，`origin` 指向本仓库 |
| `HUAHUO_TEST_ACR_REPOSITORY` | ACR VPC 域名、命名空间和 Server 仓库 |
| `HUAHUO_TEST_ACK_CONTEXT` | 已核验的目标测试 ACK kubeconfig context |
| `HUAHUO_TEST_BUILD_PLATFORM` | 可选，例如 `linux/amd64`，根据测试节点架构设置 |
| `HUAHUO_TEST_ACK_NODE_IMAGE` | 可选，同一 ACR 实例中按 digest 固定的基础镜像 |
| `HUAHUO_TEST_ACK_STATE_DIR` | 可选，默认 `/var/lib/huahuo-test-ack`，存放私有日志和执行锁 |
| `HUAHUO_TEST_ACK_BOOTSTRAP_EMPTY_DB` | 默认 `false`。只有首次部署明确选定的空库时，才在宿主受控配置中设为 `true` |
| `HUAHUO_TEST_ACK_EXPECTED_DB_HOST` | 部署必填，预期测试 RDS 的主机名 |
| `HUAHUO_TEST_ACK_EXPECTED_DB_PORT` | 可选，预期测试 RDS 的端口，默认 `5432` |
| `HUAHUO_TEST_ACK_EXPECTED_DATABASE` | 部署必填，预期测试库名称 |
| `HUAHUO_TEST_ACK_SMOKE_ENV` | 现有库滚动发布必填。使用宿主受控目录的绝对文件路径，由发布账号持有，权限为 0600 或 0400。填写 `SMOKE_ACCESS_TOKEN`、`SMOKE_USER_ID`、`SMOKE_WORKSPACE_ID`，可选填写两个冒烟超时键。入口固定为测试网关 |

宿主核对 `origin/test` 仍是传入的完整 SHA，用 [build-and-push.sh](build-and-push.sh) 从 Git 归档构建并推送，取得 `仓库@sha256:…`。手动发布演练使用 `bash deploy/k8s/verify-from-ecs.sh "$TEST_SHA" --rollout`。只验收候选镜像时省略 `--rollout`。GitHub 发布只接受包含目标 SHA 和 digest 的 `deployed` 回执。构建及验收详情保存在 ECS 的私有状态目录。

## ACK 验收

先在测试集群准备 `ns-applications` 命名空间、镜像拉取凭据、应用 ConfigMap、分角色 Secret 和适用的 CA。ECS 上的 K8s 身份在该命名空间拥有 Job 创建和读取、Pod 查询和读取日志权限。验收数据库应为已初始化的测试库，Redis 队列和外部依赖使用本次选定的测试环境。 [首次准备集群](README.md#首次准备集群)

[verify-candidate.py](verify-candidate.py) 根据现有工作负载清单生成短时 Job，每个 Job 都引用上述同一 digest 和对应角色的环境变量、Secret、CA 与 ServiceAccount。Job 使用专用标签。首轮依次执行以下检查。

1. 五个角色跑 `config`，验证实际注入的配置及清单声明的配置断言。
2. 迁移账号跑 `db-preflight`，验证已执行迁移编号与校验和；API 执行清单声明的只读 `external` 检查。
3. 五个角色跑 `db-verify`，验收目标数据库结构与声明的字段、权限或数据断言。四个运行角色继续执行 `runtime`，验证实际依赖与运行配置。

现有库发布校验上一次成功 SHA 和实际 Deployment digest。候选不兼容、实际部署偏离记录或发现未在本期清单声明的待执行迁移时停止。没有待执行 SQL 时核对历史后进入数据库验收，不创建迁移 Job。

有待执行 SQL 时，先在现有网关用专用测试账号验证旧版 API，再按剩余时间决定是否启动迁移 Job。迁移器确认连到指定测试库，取得 PostgreSQL 锁后重新核对历史 checksum 和待执行编号。每个文件对应一次事务，包含 SQL、共享运行账号所需授权及本次历史记录。执行器确认 Job 回执与预检编号一致、待执行迁移归零，再验收各角色的数据库与运行环境。发布期间保持数据库 Secret 指向已核对的目标。

字段检查写在本期计划的 `database.verifySql`，由每个角色执行。仓库已有一个简短的例子，检查 `resources.size_bytes` 为 `bigint NOT NULL`。配置值检查写入本期 `configuration.verifyFile`，例如检查实际的搜索索引模式。这两个文件使用本期计划 ID 的目录。日志会分别记录基础数据库断言、附加断言和配置检查的数量。候选清单未声明专项脚本时，附加检查数为零。 [字段例子](../../scripts/release/changes/20261120-worktree-sync/verify-db.sql) · [配置例子](../../scripts/release/changes/20261119-milvus-textless/verify-config.mjs) · [已有门禁实现](../../src/release/gates.ts)

滚动更新前对所有角色做服务端 dry-run。数据库与候选运行环境通过后，经 Node01 测试 HTTPS 网关读取旧版 `/health/ready`，并用专用账号请求 `GET /api/v1/me/status`，检查返回的用户和默认工作区。执行器通过旧 ACK API Pod 的请求完成日志确认两次响应由已记录 digest 对应的容器处理。发布身份需要读取旧 Pod 日志，API 日志级别需允许 info。网关回源、凭据或请求验证失败时，四个 Deployment 均不更新。

有迁移的发布按数据库报告的排空预算加五分钟计算默认滚更时间，另为迁移 Job、迁移后验收和网关检查预留时间。受 85 分钟宿主上限限制，剩余时间不足时在写库或滚更前停止。60 分钟排空配置需要单独安排发布窗口。迁移和旧版检查通过后，依次更新 Worker、Scheduler、API 和 Admin。发布后继续验收 Node01 网关的健康和鉴权，全部通过后更新 `last-release.json`。每次冒烟读取当时有效的 JWT。凭据即将过期时，可由发布账号原子替换受控文件。

首次更新 Deployment 前失败时，先核对 Job、迁移历史和旧版 API；成功提交的迁移保留，重试只执行仍待执行的编号。已经有 Deployment 更新时，先将实际镜像与上次成功记录对齐并确认环境状态，再重试。

## 首次部署到指定空库

在宿主受控配置中填写首次部署的变量。固定云助手命令仍只接收已通过 CI 的 `sha`。在同一个空测试库配置两个登录账号。`huahuo_migrator` 负责迁移并管理 `public` 的授权，`huahuo_normal` 由四个运行角色共用，提前授予它 `public` 的 `USAGE`。确保现有迁移引用的 `huahuo_api`、`huahuo_admin`、`huahuo_worker`、`huahuo_scheduler` 角色存在。缺失的角色可创建为 `NOLOGIN`。已有高权限账号保持原有登录方式，运行账号无需加入这些角色。目标必须是已确认的测试 ACK context 和 `ns-applications` 命名空间，提前准备 API Service、`ServiceAccount/sa-huahuo-server`、ACR 拉取授权、数据库和应用 Secret、CA、Redis、共享对象存储配置。

首次部署的 Kubernetes 身份还需要在该命名空间查询 API Service 和 ServiceAccount，查询 Pod，创建 Deployment 并观察滚动状态。将初始 API Service 限定为现有 `ClusterIP` 或受控 NodePort，Admin 继续使用私有入口。

1. 使用同一镜像和各角色的真实配置执行只读预检。逐角色确认 DSN 主机名、端口、数据库名、实际数据库账号，拒绝带查询参数或片段的 DSN，以及已有业务对象的数据库。API 与 Worker 使用共享对象存储配置。写库前执行发布清单中的只读外部依赖检查。
2. 迁移 Job 在执行迁移前重新检查目标与空库状态，从 `0001` 开始初始化。完成后合并授予显式的表、列和序列权限，运行账号对 `schema_migrations` 只有查询权限。再按正常预检核对数据库历史和校验和，执行字段、权限和运行时检查。
3. 创建 Worker、Scheduler、API、Admin 四个 Deployment，逐个等待就绪。宿主写入 `first-release.json`，记录实际部署的 SHA 和 digest。Actions Summary 的 SHA 与 digest 同时适用于纯验证模式，部署证据以此记录为准。入口就绪后，用新库的测试用户运行 [现有鉴权冒烟脚本](../../scripts/release/smoke.mjs)，单独记录入口验收结果。

验证码保留为独立验收项。在私有 API 配置中填写测试群 Webhook 和可选签名密钥。ACK 首发只校验配置，真实下发和验证码校验另行验收。

首次操作中断时先核对数据库迁移记录、Job、Deployment 和宿主日志。已发生写入或部分部署时，空库检查或已有工作负载检查会停止后续首次执行。普通候选验收仍可按原方式验证已初始化数据库。
