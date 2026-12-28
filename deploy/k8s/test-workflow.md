# 花火 Server 测试 K8s 集群 发布

从通过 CI 的 `test` 提交构建，使用 ACR VPC 地址推送。ACK 用同一个 digest 执行验收 Job，再滚动更新现有 Deployment。结果记录 Git SHA 和镜像 digest。新环境的一次性空库部署使用下文的首发模式。

## GitHub Actions

「检查并测试服务端代码」运行类型检查、Lint、应用编译、单元和契约测试，以及独立的 PostgreSQL、Redis 集成测试。集成任务会从发布清单的基准演练迁移。[服务端检查工作流](../../.github/workflows/release-smoke-check.yml) · [集成测试入口](../../scripts/integration.mjs)

[发布到测试环境](../../.github/workflows/test-server-release.yml) 使用受保护的 `main` 上的控制代码，在 `test` 合并提交通过 push CI 后部署到测试 K8s 集群。它先检查发布意图和兼容清单，发布任务再次核对候选 SHA 后才通过 OIDC 换取测试角色的临时云凭据，随后调用固定云助手命令并等待部署回执。手动恢复从 `main` 启动，执行同样的校验。

发布失败时，Actions 摘要记录失败阶段、已识别的原因及可用的 Job 名和云助手执行 ID。飞书卡片的失败阶段显示同一句简短原因，例如「Worker 配置验收失败（ACK 节点可调度 CPU 不足）」。进一步排查可用执行 ID 对应到 Node01 的私有日志。

候选检查从 GitHub 的 `test` 环境部署记录定位宿主回执，分别取得 Server 和独立声纹的业务 SHA。环境记录本身的 Git SHA 属于 `main` 控制流程。第一次读取旧记录时会向前追溯。后续部署在受保护任务中携带另一项服务已验收的 SHA，纯文档运行记录引用当时最新的环境部署 ID。该 ID 变化就重新核对。缺少可信基准时停止，并保留已有记录。公网验收任务只读 GitHub 回执和公网入口。

部署回执记录实际更新的服务和部署起止时间。回执中的部署起止时间从候选配置验收开始，到集群镜像核对完成为止。常规 Server 发布的 Actions 摘要额外记录实际构建推送、候选配置与依赖预检、迁移、数据库与运行时验收、后端切换、入口与 H5 检查各阶段的秒数；各段以实际控制脚本时间为准。未取得计时回执时保留原部署结果。Actions 验证公网入口后报告发布成功。通知通过候选的完整 SHA 关联同一 `test` 提交的成功 push CI。读取 Node01 回执遇到暂时故障时，Actions 只重查同一条命令。持续失联时，用摘要里的执行 ID 核实现场后再决定是否恢复。

启用飞书实时进度时，Actions 更新发布条件、权限预检和公开入口验收。常规 Server 和 Voiceprint 发布的 K8S 阶段由 Node01 报告构建、迁移、正在更新的服务，并通过现有 Auth 更新同一张卡片。只有公网检查通过才由 Actions 发布成功终态。通知不可用时继续执行发布并由 Actions 收口。

| 变量 | 对应值 |
| --- | --- |
| `TEST_ACK_BUILDER_INSTANCE_ID` | 受保护工作流中固定的北京 Node01 ECS 实例 ID |
| `TEST_ACK_RELEASE_COMMAND_ID` | 受保护工作流中固定的 Server 测试发布命令 ID |
| `TEST_ACK_AUTO_RELEASE` | 仓库级变量。设为 `false` 暂停自动触发 |

Server 测试发布使用专用 RAM 角色 `huahuo-server-test-ack-release` 调用固定 Node01 保存命令并读取结果，使用 `InvokeCommand` 与 `DescribeInvocationResults`。保存命令的唯一参数 `sha` 取值为 `<test_sha>.<run_id>`。宿主入口 `/opt/huahuo-test-ack/ops/run-release.sh` 加载受保护的控制代码。归档交接脚本核对运行、实际部署任务、业务 SHA 和当前 main 控制 SHA，再执行该控制提交中固定的 `deploy/k8s` 归档。成功回执返回业务 SHA、镜像 digest、控制 SHA 与原运行 ID。维护另行核对负责人和窗口。保存命令上限 85 分钟，Actions 轮询上限 87 分钟，STS 会话上限 90 分钟。剩余时间不足时，执行器在更新 Deployment 前停止。[测试发布手册](../../docs/runbooks/test-server-release.md#连续合并与失败恢复)

工作流使用现有共享 OIDC Provider `github-actions`。Provider 使用签发方 `https://token.actions.githubusercontent.com` 和受众 `sts.aliyuncs.com`。Server 专用角色只信任本仓库 `environment:test` 的 OIDC subject。

### 声纹服务

独立声纹代码和 CI 合入 `test` 后，同一工作流核对合并 PR、服务端必过检查 `Server CI` 及该提交最近一次成功的「测试声纹识别服务」push 检查。手动恢复也核对当前 `test` 头的合并 PR。应用发布清单的变更继续走 Server 发布。

Node01 现有保存命令取受保护 `main` 的 `deploy/k8s` 归档，执行其中的 `verify-from-ecs.sh`。该入口核对测试分支头、合并提交相对第一父提交的变更以及重命名两端，并再次核对声纹 CI。纯声纹变更交给同一归档中的 `voiceprint/release-from-node01.sh`，使用受审的 `voiceprint/k8s.yaml`、既有 ACR 和测试 K8s 集群 权限。独立宿主控制文件在 `main` 维护。声纹成功回执记录 SHA、digest、声纹服务以及滚动更新的起止时间。

## 内网构建 ECS

构建机使用既有的 Git 读权限、Git、Docker/Buildx、jq、Python 3、curl、timeout、kubectl、flock 和系统 PATH 中的阿里云 CLI。Docker 凭据使用已有的 ACR VPC 仓库推送权限。宿主固定命令从受保护的控制版本执行 [verify-from-ecs.sh](verify-from-ecs.sh)，并使用以下宿主配置。

| 变量 | 对应值 |
| --- | --- |
| `HUAHUO_TEST_SOURCE_CHECKOUT` | Server 的专用 Git checkout，`origin` 指向本仓库 |
| `HUAHUO_TEST_ACR_REPOSITORY` | 现有北京 ACR 实例的 VPC 域名、命名空间和 Server 仓库。Node01 在签发集群凭据前校验地址 |
| `HUAHUO_TEST_ACK_CONTEXT` | 已核验的目标测试 K8s 集群 kubeconfig context |
| `HUAHUO_TEST_BUILD_PLATFORM` | `linux/arm64`。四个 Server Deployment 和验收、迁移 Job 使用对应节点选择条件 |
| `HUAHUO_TEST_ACK_NODE_IMAGE` | 可选，同一 ACR 实例中按 digest 固定的基础镜像 |
| `HUAHUO_TEST_ACK_STATE_DIR` | 可选，默认 `/var/lib/huahuo-test-ack`，存放私有日志和执行锁 |
| `HUAHUO_TEST_ACK_BOOTSTRAP_EMPTY_DB` | 默认 `false`。只有首次部署明确选定的空库时，才在宿主受控配置中设为 `true` |
| `HUAHUO_TEST_ACK_EXPECTED_DB_HOST` | 部署必填，预期测试 RDS 的主机名 |
| `HUAHUO_TEST_ACK_EXPECTED_DB_PORT` | 可选，预期测试 RDS 的端口，默认 `5432` |
| `HUAHUO_TEST_ACK_EXPECTED_DATABASE` | 部署必填，预期测试库名称 |
| `HUAHUO_TEST_ACK_SMOKE_ENV` | 可选，宿主私有的验收账号配置文件，含现有冒烟需要的有效 JWT、用户和工作区 |

宿主核对 `origin/test` 仍是传入的完整 SHA，用 [build-and-push.sh](build-and-push.sh) 从 Git 归档构建并推送，取得 `仓库@sha256:…`。手动发布演练使用 `bash deploy/k8s/verify-from-ecs.sh "$TEST_SHA" --rollout`。只验收候选镜像时省略 `--rollout`。GitHub 发布只接受包含目标 SHA 和 digest 的 `deployed` 回执。构建及验收详情保存在 ECS 的私有状态目录。

### 每次发布自动签发 ACK 凭据

`verify-from-ecs.sh` 核对 test 提交后，在首次访问集群以及构建和迁移之前执行 [refresh-test-credentials.sh](refresh-test-credentials.sh)。脚本通过 Node01 IMDSv2 获取现有实例角色的 STS，核对实例 ID 和账号，再读取指定测试集群的 15 分钟私网 kubeconfig，为 `ns-applications/huahuo-server-test-release` 签发两小时令牌。令牌剩余时间须超过 90 分钟，足以覆盖 85 分钟的远端执行预算。脚本验证实际身份和 API Deployment 读取权限后，原子替换 `$HUAHUO_TEST_ACK_STATE_DIR/credentials/test-kubeconfig`，默认根目录为 `/var/lib/huahuo-test-ack`。父目录权限为 `0700`，文件为 `0600`。 [ACK 临时 kubeconfig API](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-describeclusteruserkubeconfig)

本次执行导出的 `KUBECONFIG` 由 Server、H5 和声纹分支的子进程共同继承。旧运行令牌过期或文件缺失时重新签发，刷新过程使用实例身份。失败保留旧文件，中止当前发布，并通过现有回执的 `credentials` 阶段和 `CREDENTIAL_*` 原因码显示具体失败位置。临时证书、私钥和响应只存放在私有临时目录，进程正常退出或收到终止信号时清理。

启用前，由账号 `1472289886746775` 的现有授权维护者完成一次性准备。

1. 确认 node01 的系统 PATH 可以调用阿里云 CLI，当前实例角色可通过 IMDSv2 获取 STS。
2. 将 [单集群 RAM 权限清单](test-token-issuer-policy.json) 附加到该现有实例角色。如果 Agent 已为同一实例角色配置相同的单集群权限，可复用该授权。
3. 在指定测试 K8s 集群 应用 [令牌签发 ClusterRole](test-token-issuer.yaml)。通过 ACK 的授权页面，为上述 RAM 角色添加自定义角色 `huahuo-server-test-token-issuer`，范围选择 `ns-applications`。它只允许为 `huahuo-server-test-release` 创建令牌。该发布 ServiceAccount 沿用现有部署权限。 [ACK 自定义授权](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/user-guide/best-practices-of-authorization)
4. 核对现有 RAM 和 ACK 权限条目并保留它们。GrantPermissions API 会覆盖目标主体的已有集群授权，调用时须带上完整的既有条目。 [授权 API](https://help.aliyun.com/en/ack/ack-managed-and-ack-dedicated/developer-reference/api-cs-2015-12-15-grantpermissions)
5. 权限预置验证后，再合入受保护 main 的控制变更。固定云助手命令会归档整个 `deploy/k8s`，自动带入新脚本。用准确 test SHA 验收一次正常发布，分别记录续签、rollout 和成功回执。

本次没有新增应用 ENV、Secret 或数据库迁移。撤销续签接入时，只移除此次增加的实例角色策略和自定义角色授权，并恢复经过审核的发布控制版本。已签发的短期令牌按有效期到期。

## ACK 验收

先在测试集群准备 `ns-applications` 命名空间、镜像拉取凭据、应用 ConfigMap、分角色 Secret 和适用的 CA。ECS 上的 K8s 身份在该命名空间拥有 Job 创建和读取、Pod 查询和读取日志权限。验收数据库应为已初始化的测试库，Redis 队列和外部依赖使用本次选定的测试环境。 [首次准备集群](README.md#首次准备集群)

[verify-candidate.py](verify-candidate.py) 根据现有工作负载清单生成短时 Job，每个 Job 都引用上述同一 digest 和对应角色的环境变量、Secret、CA 与 ServiceAccount。Job 使用专用标签。首轮依次执行以下检查。

1. 五个角色跑 `config`，验证实际注入的配置及清单声明的配置断言。
2. 迁移账号跑 `db-preflight`，验证已执行迁移编号与校验和；API 执行清单声明的只读 `external` 检查。
3. 五个角色跑 `db-verify`，验收目标数据库结构与声明的字段、权限或数据断言。四个运行角色继续执行 `runtime`，验证实际依赖与运行配置。

现有库发布校验上一次成功 SHA 和各 Deployment 实际使用的 digest。清单明确允许本期兼容增量时，待执行版本必须是该清单的连续后缀。通过配置、数据库和外部依赖预检后，按同一 digest 创建最长 120 秒的一次性迁移 Job。它锁内复查待执行版本和可选的数据库前置断言，应用增量并同步显式运行权限。已经应用到目标版本时，可重试权限同步。随后核对账本、各角色权限及运行就绪，再开始滚动。

历史清单遇到待执行 SQL 由维护人按 [测试发布步骤](README.md#从镜像到-pod) 处理。不兼容候选和工作负载漂移会在进入自动滚动前停止。已确认的空库按下文完成首次部署。

现有环境没有待执行迁移时，配置、数据库验收和运行时 Job 只覆盖发布清单中的业务角色，迁移角色继续核对数据库目标和迁移账本。API 外部依赖 Job 随 API 发布执行，测试入口健康仍由发布脚本检查。首发和有迁移的发布继续覆盖全部数据库角色。

字段检查写在本期计划的 `database.verifySql`，由每个角色执行。仓库已有一个简短的例子，检查 `resources.size_bytes` 为 `bigint NOT NULL`。配置值检查写入本期 `configuration.verifyFile`，例如检查实际的搜索索引模式。这两个文件使用本期计划 ID 的目录。日志会分别记录基础数据库断言、附加断言和配置检查的数量。候选清单未声明专项脚本时，附加检查数为零。 [字段例子](../../scripts/release/changes/20261120-worktree-sync/verify-db.sql) · [配置例子](../../scripts/release/changes/20261119-milvus-textless/verify-config.mjs) · [已有门禁实现](../../src/release/gates.ts)

滚动更新以候选 `scripts/release/plan.json` 的 `services` 为准。服务名为 `worker`、`scheduler`、`api-server`、`admin`、`h5`，不从共享镜像 digest 变化推定所有角色都需重启。只对选中的角色做更新 dry-run 和实际 image patch；多个角色仍按 Worker、Scheduler、API、Admin、H5 的顺序处理，选中 Worker 时保留新 Pod 就绪与旧 Pod 退出的交接检查。未选中的角色继续保留原 Deployment、配置和镜像；原有只读配置、数据库、依赖、就绪及并发变更检查继续执行。新增 SQL 仍要求选择全部四个数据库运行角色，停用的非必需 ENV 残留不会强制重启角色。

`last-release.json` 的 `roleDigests` 分别记录各角色的成功镜像，`updatedRoles` 记录该次选择的服务。旧的单 digest 记录在首次使用时按当时已部署的四个或五个角色展开，核对真实 Deployment 一致后才允许继续。已有 `roleDigests` 的记录必须完整且与实际运行状态一致，不再使用顶层 `digest` 覆盖其他角色。顶层 SHA 表示最近一次成功发布，顶层 digest 表示该候选镜像，不代表所有容器均已更新到这一镜像。发布完成前再次核对全体角色应使用的 digest 和就绪状态，再原子替换成功记录；中断时保留此前成功记录，先查实际部分更新，不盲目重跑。

验收 Node01 上的 HTTPS 健康与匿名拒绝，配置了专用账号时继续执行带身份的冒烟。回执包含 SHA、digest 及可确认的迁移和容器进度。缺少回执时先核实现场，已有迁移提交时按账本确定恢复点。首次空库部署仍完整创建四个数据库角色及候选包含的 H5。

`roleDigests` 的键为 `worker`、`scheduler`、`api`、`admin` 及已部署时的 `h5`；清单中的 `api-server` 在执行器内映射为 `api`。首次选择性发布后，旧的仅支持统一 digest 的控制脚本会因基准不符而拒绝继续；回退控制代码时应保留逐角色记录的读取与校验，不能将顶层 digest 当成全体容器的镜像。

## 首次部署到指定空库

在宿主受控配置中填写首次部署的变量。固定云助手命令仍只接收已通过 CI 的 `sha`。在同一个空测试库配置两个登录账号。`huahuo_migrator` 负责迁移并管理 `public` 的授权，`huahuo_normal` 由四个运行角色共用，提前授予它 `public` 的 `USAGE`。确保现有迁移引用的 `huahuo_api`、`huahuo_admin`、`huahuo_worker`、`huahuo_scheduler` 角色存在。缺失的角色可创建为 `NOLOGIN`。已有高权限账号保持原有登录方式，运行账号无需加入这些角色。目标必须是已确认的测试 K8s 集群 context 和 `ns-applications` 命名空间，提前准备 API Service、`ServiceAccount/sa-huahuo-server`、ACR 拉取授权、数据库和应用 Secret、CA、Redis、共享对象存储配置。

首次部署的 Kubernetes 身份还需要在该命名空间查询 API Service 和 ServiceAccount，查询 Pod，创建 Deployment 并观察滚动状态。将初始 API Service 限定为现有 `ClusterIP` 或受控 NodePort，Admin 继续使用私有入口。

1. 使用同一镜像和各角色的真实配置执行只读预检。逐角色确认 DSN 主机名、端口、数据库名、实际数据库账号，拒绝带查询参数或片段的 DSN，以及已有业务对象的数据库。API 与 Worker 使用共享对象存储配置。写库前执行发布清单中的只读外部依赖检查。
2. 迁移 Job 在执行迁移前重新检查目标与空库状态，从 `0001` 开始初始化。完成后合并授予显式的表、列和序列权限，运行账号对 `schema_migrations` 只有查询权限。再按正常预检核对数据库历史和校验和，执行字段、权限和运行时检查。
3. 创建 Worker、Scheduler、API、Admin 四个 Deployment，逐个等待就绪。宿主写入 `first-release.json`，记录实际部署的 SHA 和 digest。Actions Summary 的 SHA 与 digest 同时适用于纯验证模式，部署证据以此记录为准。入口就绪后，用新库的测试用户运行 [现有鉴权冒烟脚本](../../scripts/release/smoke.mjs)，单独记录入口验收结果。

短信验证码保留为独立验收项。本轮 ACK 首发校验短信配置的格式。在新短信服务接入后，另行验证真实下发、验证码校验及失败处理。

首次操作中断时先核对数据库迁移记录、Job、Deployment 和宿主日志。已发生写入或部分部署时，空库检查或已有工作负载检查会停止后续首次执行。普通候选验收仍可按原方式验证已初始化数据库。

## H5 容器

候选含 `src/entrypoints/h5.ts` 时，同一 Server 镜像同时提供独立 H5 容器。普通发布只有 `services` 包含 `h5` 才验证其候选配置、构建产物并创建或滚动更新 H5；仅包含 H5 源码不会使 Admin 等其他发布顺带更新 H5。首次增加 H5 必须在清单中显式选择它，移除已有 H5 仍需独立退役安排。

选中 H5 时先对其 Deployment、ClusterIP Service 及 NetworkPolicy 做服务端 dry-run，原有应用验收后再切换 H5。已有 H5 始终纳入成功镜像基准核对。API、H5 更新、首次部署及维护窗口仍检查 H5 就绪和公开入口；普通 Worker、Scheduler 或 Admin 的发布即使遇到独立 H5 入口或就绪异常，也可以按其本次角色范围完成。H5 镜像、对象身份或后端角色的基准漂移仍使发布停止。`services: ["h5"]` 不会更新四个后端 Deployment；后续 Admin-only 发布也会保留 H5 已成功发布的独立 digest。

公开 H5 验收在 HTTPS 健康检查后请求首页及其一个 Vite 模块入口，确认同源 JS 可读取。H5 使用 `huahuo-h5.ns-applications.svc.cluster.local:3000`，test 公开地址为 `https://h5-test.hzkeyouxiang.cn`。首次发布前宿主入口须已配置，H5 rollout 和冒烟预留额外 6 分钟，执行器必须为其预留时间；未通过不得写成功回执。现有保存命令从 main 归档读取 `deploy/k8s`，无需新云命令、身份或凭据。现有测试发布身份的 H5 权限由 `h5-release-rbac.yaml` 提供：H5 对象的 get/patch 按名称限制；Deployment、Service、NetworkPolicy 的 create 限于 ns-applications。Kubernetes RBAC 无法用 resourceNames 限制顶层 create，请由管理员审核后在初次准备集群时应用。该清单绑定现有 huahuo-server-test-release，不新增账号、Secret、数据库或 RAM 权限。当前 test 已由用户明确授权应用并复核。

## Web 容器

候选包含 `src/entrypoints/web.ts` 且清单显式选择 `web` 时，使用同一 Server 镜像创建或更新 `huahuo-web` Deployment、ClusterIP Service 和 HTTP NetworkPolicy。Web 不读取后端 Secret，不参与数据库角色连接。沿用现有发布 ServiceAccount，首次发布前须应用更新后的 `h5-release-rbac.yaml` 并完成 Web 测试入口接入。预检验证镜像内 Web 构建产物、健康接口和集群 dry-run；集群回执记录 Web 的独立 digest。公网验收再核对 `https://web-test.hzkeyouxiang.cn/health/ready`、HTML 和脚本资源。
