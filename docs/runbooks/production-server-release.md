# 正式 Server 发布

主线 push CI 成功后，[主线发布工作流](../../.github/workflows/main-release-readiness.yml)生成摘要。仅合并或直接在 GitHub 合并时，流程止于摘要。Owner 在 Harness 选择「合并并发布」时，工作流核对合并提交、两个父提交、PR 和合并人。只有核对成功且 `PRODUCTION_ACK_AUTO_RELEASE` 为 `true` 时，才进入 `production` 审批。批准后再次核对 main、CI、清单和身份。正式发布仅使用当前仓库的 main 完整 SHA。

## 接入配置

- GitHub `production` 环境变量 `PRODUCTION_ACK_INSTANCE_ID`、`PRODUCTION_ACK_COMMAND_ID` 和 `PRODUCTION_ACK_ROLE_ARN` 分别指向正式 Master01、独立云助手命令及 `huahuo-server-production-ack-release`。角色只信任本仓库 production OIDC，仅能调用指定命令和读取回执。禁止复用测试角色和命令。
- 在 Master01 安装受控的 [正式入口](../../deploy/k8s/run-production-control.sh)，云助手仅传入 `sha` 参数，值为完整 SHA 和运行 ID，以点连接。入口验证 GitHub 当前作业，使用 `/opt/huahuo-server` 和私有目录 `/var/lib/huahuo-production-ack`。宿主通过 GitHub API 核对 main 和提交树，复用本地已核对的提交。缺少提交时按完整 SHA 拉取。构建前后再次检查远端 main，从受保护的 Git 提交归档发布脚本，使用独立状态与锁。
- 正式宿主配置 `HUAHUO_PRODUCTION_INSTANCE_ID`、`HUAHUO_PRODUCTION_ACK_CLUSTER_ID`、`HUAHUO_PRODUCTION_ACK_ENDPOINT` 和 `HUAHUO_PRODUCTION_ACR_REPOSITORY`。正式发布机需要 Docker Buildx、北京 ACR 内网推送权限及 ARM64 节点。实例角色只允许为正式集群申请临时凭据，签发 `ns-applications` 中 `huahuo-server-production-release` 的短期令牌。
- 核对正式集群的命名空间、工作负载账号、Service、配置和 Secrets。核对正式 PostgreSQL 的 `HUAHUO_PRODUCTION_DB_HOST`、`HUAHUO_PRODUCTION_DATABASE` 和可选 `HUAHUO_PRODUCTION_DB_PORT`，使用 `verify-full` 和正式 CA，区分迁移与运行账号。核对 Redis、OSS、Auth 及应用密钥来源。`HUAHUO_PRODUCTION_ACK_SMOKE_ENV` 指向宿主私有文件，使用专用验收账号、工作区和短期授权。使用托管验收时，设置`HUAHUO_PRODUCTION_MANAGED_SMOKE=true`，私有文件只保留`SMOKE_USER_ID`和`SMOKE_WORKSPACE_ID`两行，按此顺序填写。预检核对专用账号、默认工作区和签名密钥。发布后 API 验收任务签发两分钟的 App 会话，执行既有六项 HTTPS 检查，结束时撤销本次会话。
- 核对 Master01 反向代理和 ACK 上游。正式入口为 `api.huahuoai.net`、`h5.huahuoai.net` 和 `huahuoai.net`。确认 `www.huahuoai.net` 指向首页。正式配置准备完成后再启用仓库开关。若集群内访问同机公网地址超时，在正式宿主配置 `HUAHUO_PRODUCTION_GATEWAY_IP` 为入口内网 IPv4。仅验收任务使用该地址解析 API 域名，保留 HTTPS 证书校验。

## 首发依赖核对

- Server 使用 `online` 实例的 `huahuo-online` 库。迁移账号 `huahuo_migrator` 持有数据库和迁移对象。四个服务通过 `huahuo-db-runtime` 使用 `huahuo_normal`，仅授予连接和 `public` 的 `USAGE`，由迁移任务按表授权。首发前核实基线引用的 `huahuo_api`、`huahuo_worker`、`huahuo_scheduler` 三个不可登录角色和已有 `huahuo_admin`，核实运行账号没有角色成员资格、建表权限或授权权限。
- Agent 使用独立库 `huahuo-agent` 和普通账号 `huahuo_agent`。提前准备 Agent 仓库的 production overlay 和独立凭据。先让 Server API 就绪，再启动 Agent。Agent 的预检需要 `huahuo-api:3000` 返回就绪状态，匿名内部鉴权返回 401。再核对 `huahuo-agent:4111` 可达。Server 的发布清单只管理 Server 工作负载。
- `huahuo-redis` 中的 `REDIS_CACHE_URL` 和 `REDIS_QUEUE_URL` 指向正式 apiserver 的 Redis，分别使用 `/0` 和 `/1`，业务键前缀为 `huahuo-online`。核对正式声纹服务 `huahuo-voiceprint.ns-applications.svc.cluster.local:8000` 和其独立令牌。先确认这两个依赖可用，再启动 Server。
- API 和 Worker 从正式 `huahuo-api-env` 读取北京 Zilliz 的 PrivateLink 地址。`MILVUS_ADDRESS` 使用主机名和端口，`ZILLIZ_ENDPOINT` 在同一地址前加 `https://`。向量检索和声纹分别通过 `MILVUS_DATABASE` 和 `VOICEPRINT_MILVUS_DATABASE` 显式选择 `huahuo_online`。两个环境使用同一集群中的独立 Database，测试继续使用 `default`。提前在正式 VPC 内验证私网解析、TLS、正式令牌权限及目标库。单独准备声纹集合时也须显式指定该库，避免命令行默认库。
- Admin 的组织登录使用 `https://auth.hzkeyouxiang.cn`，在 `huahuo-admin-env` 配置对应 production 客户端密钥和正式回调。正式 API 使用阿里云短信，沿用已核准的短信签名和模板，核对 `SMS_ALIYUN_SIGN_NAME` 和 `SMS_ALIYUN_TEMPLATE_CODE`。正式 OSS 使用私有桶 `huahuo-online`。

## 首发与后续发布

首发在宿主配置 `HUAHUO_PRODUCTION_BOOTSTRAP_SHA` 为本次批准的完整 SHA。没有正式回执时必须核实空库、账号和无现有业务 Deployment。执行完整迁移历史并启动四个运行角色、H5 和 Web。如果已单独执行首发迁移，设置`HUAHUO_PRODUCTION_DB_PREPARED=true`。此时首发校验现有完整迁移历史、运行权限和依赖，要求待执行迁移为零。沿用首发的主线 SHA、审批和空集群检查。成功后记录各角色镜像摘要。已有正式回执时核对实际镜像和清单基准，只更新清单指定的角色。正式清单要求 `smoke: authenticated`。

首发如果只留下一个已就绪的 Worker，核对原执行记录、实际 Pod、Deployment 和镜像后，在宿主设置 `HUAHUO_PRODUCTION_BOOTSTRAP_WORKER_DIGEST` 为原镜像摘要。新候选须通过 main CI 和正式审批。脚本检查原摘要、工作负载配置和 Pod 归属，使用按名称读取的方式等待就绪。完整验收成功后按原流程记录正式回执。

如果四个运行角色已就绪且尚未写入首发回执，核实每个角色的实际镜像与原执行记录一致后，使用 `HUAHUO_PRODUCTION_BOOTSTRAP_RUNTIME_DIGEST` 记录该摘要并移除首发 Worker 单独恢复设置。新候选仍需通过 CI 和 Owner 审批。恢复时校验四个角色和 Pod 的归属及镜像，按原发布顺序更新并完成验收。

正式发布复用测试的构建、配置预检、迁移、运行时验收和滚动更新脚本。核对 API、匿名请求、认证冒烟及 H5、Web 公网入口。若部署成功后公网探测失败，先查实际回执、入口和镜像。若库或容器已发生变化，先查实状态再准备后续提交。禁止直接重跑原作业。测试维护窗口和声纹独立发布另行处理。
