# 正式 Server 发布

主线 push CI 成功后，[主线发布工作流](../../.github/workflows/main-release-readiness.yml)生成摘要。仓库变量 `PRODUCTION_ACK_AUTO_RELEASE` 未设置时只生成摘要。启用后，正式发布作业使用 `production` 环境，由 Owner 批准。工作流在批准后再次核对 main、CI、清单和身份。正式发布仅使用当前仓库的 main 完整 SHA。

## 接入配置

- GitHub `production` 环境变量 `PRODUCTION_ACK_INSTANCE_ID`、`PRODUCTION_ACK_COMMAND_ID` 和 `PRODUCTION_ACK_ROLE_ARN` 分别指向正式 Master01、独立云助手命令及 `huahuo-server-production-ack-release`。角色只信任本仓库 production OIDC，仅能调用指定命令和读取回执。禁止复用测试角色和命令。
- 在 Master01 安装受控的 [正式入口](../../deploy/k8s/run-production-control.sh)，云助手仅传入 `sha` 参数，值为完整 SHA 和运行 ID，以点连接。入口验证 GitHub 当前作业，使用 `/opt/huahuo-server` 和私有目录 `/var/lib/huahuo-production-ack`。服务端从受保护的 Git 提交归档发布脚本，使用独立状态与锁。
- 正式宿主配置 `HUAHUO_PRODUCTION_INSTANCE_ID`、`HUAHUO_PRODUCTION_ACK_CLUSTER_ID`、`HUAHUO_PRODUCTION_ACK_ENDPOINT` 和 `HUAHUO_PRODUCTION_ACR_REPOSITORY`。正式发布机需要 Docker Buildx、北京 ACR 内网推送权限及 ARM64 节点。实例角色只允许为正式集群申请临时凭据，签发 `ns-applications` 中 `huahuo-server-production-release` 的短期令牌。
- 核对正式集群的命名空间、工作负载账号、Service、配置和 Secrets。核对正式 PostgreSQL 的 `HUAHUO_PRODUCTION_DB_HOST`、`HUAHUO_PRODUCTION_DATABASE` 和可选 `HUAHUO_PRODUCTION_DB_PORT`，使用 `verify-full` 和正式 CA，区分迁移与运行账号。核对 Redis、OSS、Auth 及应用密钥来源。`HUAHUO_PRODUCTION_ACK_SMOKE_ENV` 指向宿主私有文件，使用专用验收账号、工作区和短期授权。凭据留在宿主。
- 核对 Master01 反向代理和 ACK 上游。正式入口为 `api.huahuoai.net`、`h5.huahuoai.net` 和 `huahuoai.net`。确认 `www.huahuoai.net` 指向首页。正式配置准备完成后再启用仓库开关。

## 首发与后续发布

首发在宿主配置 `HUAHUO_PRODUCTION_BOOTSTRAP_SHA` 为本次批准的完整 SHA。没有正式回执时必须核实空库、账号和无现有业务 Deployment。执行完整迁移历史并启动四个运行角色、H5 和 Web。成功后记录各角色镜像摘要。已有正式回执时核对实际镜像和清单基准，只更新清单指定的角色。正式清单要求 `smoke: authenticated`。

正式发布复用测试的构建、配置预检、迁移、运行时验收和滚动更新脚本。核对 API、匿名请求、认证冒烟及 H5、Web 公网入口。若部署成功后公网探测失败，先查实际回执、入口和镜像。若库或容器已发生变化，先查实状态再准备后续提交。禁止直接重跑原作业。测试维护窗口和声纹独立发布另行处理。
