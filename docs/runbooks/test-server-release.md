# 测试服务器发布

测试服务运行在阿里云账号 `1472289886746775` 的 ACK 集群。`test` 分支的 Server CI 成功后，由受保护的 `main` 工作流自动部署到测试 ACK。

2026-12-02 实机验收：原测试库 `huahuo-test` 经批准删除后按原名重建，从 `0001` 执行至 `0008`。切换前已验证业务表为空、迁移账本、应用角色权限及零物理外键。API、Worker、Scheduler 和 Admin 已切到重建后的原名库，并逐个核对实际连接的数据库。镜像对应提交 `b7b428d`。过渡库 `huahuo_ack_test` 在确认无连接后经批准删除，重新核验测试入口正常。

测试 API 使用 `https://test-api.hzkeyouxiang.cn`。DNS 指向 Node01。已复核 HTTPS 证书有效，`/health/live` 与 `/health/ready` 返回 200，匿名访问 `/api/v1/me/status` 返回 401。候选公开地址与发布冒烟以此域名为准。

从通过 push CI 的 `test` 候选进入 `main` 的发布资格检查。显式采用兼容发布方式的候选可按清单执行已审增量。待完成的兼容条件、需要维护的候选和 Node01 现场阻断会在 Actions 摘要中说明。维护人使用同一候选，在暂停受影响调用并排空后复查数据，再执行已审步骤。操作和回执以受保护 `main` 的 ACK 手册为准。

#170 由测试负责人选定窗口、确认独立写入停止后，从受保护 main 新发起 `maintenance` 并填写完整 test SHA。数据库与 API 兼容声明保留为 `false`。普通 CI 和常规恢复继续遵循各自的资格检查。

同一次维护运行核对迁移账本、各角色镜像和入口健康后，自动记录已部署 SHA。业务方可以随时抽测和反馈。发现问题时，以实际部署的 SHA 为基准准备修复 PR，兼容的小修合入 `test` 并通过 CI 后自动发布。机器检查中断时，先核对实际账本、容器和入口状态，再决定恢复步骤。详见 [main 的测试维护手册](https://github.com/kyriswu/huahuo-server/blob/main/docs/runbooks/test-server-release.md#170-维护接入)。

## ACK 发布恢复条件

1. 在目标云账号确认共享 GitHub OIDC Provider `github-actions`、Server 专用 RAM 角色和 Node01 固定云助手命令匹配。角色信任要求本仓库的 `environment:test` OIDC subject。
2. 核对 Node01 的测试 ACK context、应用配置及当前成功发布记录。准备通过同一 SHA 的 push CI、满足发布计划前置条件的 `test` 候选。
3. 按审查流程合入 [ACK 发布工作流](https://github.com/kyriswu/huahuo-server/pull/57)，从受保护的 `main` 手动运行。核对目标提交、镜像 digest、ACK 实际部署和测试入口健康后，再启用 `TEST_ACK_AUTO_RELEASE`。

工作流的变量、权限和宿主校验见 [ACK 发布说明](https://github.com/kyriswu/huahuo-server/blob/main/deploy/k8s/test-workflow.md)。发布计划、迁移和恢复约定见[标准发布](standard-release.md)。已完成的历史验收见[验收记录](../acceptance/standard-release.md)。
