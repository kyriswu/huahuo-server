# 测试服务器发布

测试服务运行在 ACK 集群。测试 API 使用 `https://test-api.hzkeyouxiang.cn`。发布前后检查 `/health/live`、`/health/ready` 与匿名访问 `/api/v1/me/status` 的结果。

## 从 test 合并到 ACK 部署

1. 提交 `test` PR，按最近一次成功部署的 SHA 更新发布清单。
2. 合并提交的 `Server CI` 通过后，由受保护 `main` 上的 `Test server release` 校验候选。显式将仓库变量 `TEST_ACK_AUTO_RELEASE` 设为 `false` 可以暂停自动触发。
3. 通过资格检查的候选由 Node01 建成固定 digest。清单显式采用 `automatic` 或 `staged` 且本期兼容时，允许在预算内执行与清单吻合的待执行增量。配置和依赖预检通过后，Job 持迁移锁重查编号和数据库前置断言。迁移和权限验收通过后，滚动更新所选角色。
4. 已审维护候选由测试环境负责人按 PR 的协调顺序执行。历史清单有待执行 SQL 时继续走受审迁移。手动恢复从 `main` 运行 `Test server release`，采用相同的 CI、基准和兼容性检查。
5. Actions 摘要显示部署状态、阻断原因、迁移进度和后端容器是否开始更新。失联或回执不全时核对实际账本及镜像。已有 SQL 提交的失败保留成功记录，先确认剩余迁移和当前容器，再决定是否续跑。

工作流、权限和宿主校验见 [ACK 发布说明](../../deploy/k8s/test-workflow.md)。发布计划、迁移和恢复约定见[标准发布](standard-release.md)。已完成的历史验收见[验收记录](../acceptance/standard-release.md)。
