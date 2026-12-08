# 测试服务器发布

测试服务运行在阿里云账号 `1472289886746775` 的 ACK 集群。`test` 分支的 Server CI 成功后，由受保护的 `main` 工作流自动部署到测试 ACK。

2026-12-02 实机验收：原测试库 `huahuo-test` 经批准删除后按原名重建，从 `0001` 执行至 `0008`。切换前已验证业务表为空、迁移账本、应用角色权限及零物理外键。API、Worker、Scheduler 和 Admin 已切到重建后的原名库，并逐个核对实际连接的数据库。镜像对应提交 `b7b428d`。过渡库 `huahuo_ack_test` 在确认无连接后经批准删除，重新核验测试入口正常。

测试 API 使用 `https://test-api.hzkeyouxiang.cn`。DNS 指向 Node01。已复核 HTTPS 证书有效，`/health/live` 与 `/health/ready` 返回 200，匿名访问 `/api/v1/me/status` 返回 401。候选公开地址与发布冒烟以此域名为准。

## 运行角色与 H5 发布验收

当前五个常驻角色为 API、Admin、Worker、Scheduler、H5；migrate 是一次性数据库迁移角色。H5 使用同一 Server 镜像和发布候选，通过统一的 `release-gate config` 验证应用配置、发布清单必填键、已审配置断言和 H5 静态构建产物，结果沿用相同的兼容性判断。H5 不读取数据库、Redis 或后端凭据，不执行数据库、后端依赖及外部服务验收。

H5 配置门禁与 main 中的统一 ACK 发布控制配套上线：先由 owner 审核合入 main 控制 PR，再合入 test 业务 PR。配置检查通过不能单独证明已经部署；仍须核对同一发布的镜像、容器切换、域名冒烟和成功记录。

## ACK 发布恢复条件

1. 在目标云账号确认共享 GitHub OIDC Provider `github-actions`、Server 专用 RAM 角色和 Node01 固定云助手命令匹配。角色信任要求本仓库的 `environment:test` OIDC subject。
2. 核对 Node01 的测试 ACK context、应用配置及当前成功发布记录。准备通过同一 SHA 的 push CI、满足发布计划前置条件的 `test` 候选。
3. 按审查流程合入 [ACK 发布工作流](https://github.com/kyriswu/huahuo-server/pull/57)，从受保护的 `main` 手动运行。核对目标提交、镜像 digest、ACK 实际部署和测试入口健康后，再启用 `TEST_ACK_AUTO_RELEASE`。

工作流的变量、权限和宿主校验见 [ACK 发布说明](https://github.com/kyriswu/huahuo-server/blob/codex/test-ack-rolling-release/deploy/k8s/test-workflow.md)。发布计划、迁移和恢复约定见[标准发布](standard-release.md)。已完成的历史验收见[验收记录](../acceptance/standard-release.md)。
