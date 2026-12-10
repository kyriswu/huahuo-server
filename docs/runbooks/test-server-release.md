# 测试服务器发布

测试服务运行在 ACK 集群。测试 API 使用 `https://test-api.hzkeyouxiang.cn`。发布前后检查 `/health/live`、`/health/ready` 与匿名访问 `/api/v1/me/status` 的结果。

## 从 test 合并到 ACK 部署

1. 提交 `test` PR，按最近一次成功部署的 SHA 更新发布清单。
2. 合并提交的 `Server CI` 通过后，由受保护 `main` 上的 `Test server release` 校验候选。显式将仓库变量 `TEST_ACK_AUTO_RELEASE` 设为 `false` 可以暂停自动触发。
3. 通过资格检查的候选由 Node01 建成固定 digest。清单显式采用 `automatic` 或 `staged` 且本期兼容时，允许在预算内执行与清单吻合的待执行增量。配置和依赖预检通过后，Job 持迁移锁重查编号和数据库前置断言。迁移和权限验收通过后，滚动更新所选角色。
4. #170 使用 `main` 的 `Test server release`，由既有负责人新发起一次 `maintenance` 并填写准确的 test SHA。点击发起即确认窗口和独立写入已暂停。常规恢复继续用 `recover`。历史清单有待执行 SQL 时走原受审迁移。
5. Actions 摘要显示部署状态、阻断原因、迁移进度和后端容器是否开始更新。失联或回执不全时核对实际账本及镜像。已有 SQL 提交的失败保留成功记录，先确认剩余迁移和当前容器，再决定是否续跑。

### #170 维护接入

现有 Node01 保存命令仍只有一个参数 `sha`。普通运行传 40 位 SHA，维护运行传 `<sha>.<run_id>`。如果保存命令的前置校验只允许 40 位，环境负责人需在原命令中允许这两种固定格式并继续从受保护 main 执行同一入口。宿主独立核对 GitHub 运行的负责人、首次尝试、控制 SHA 和候选，并在现有发布锁内消费本次确认。

沿用 Node01 的 `HUAHUO_TEST_ACK_SMOKE_ENV`，由负责人准备现有的专用 App 验收账号，以及有效的测试 Admin 超管会话。维护使用 `SMOKE_ACCESS_TOKEN`、`SMOKE_USER_ID`、`SMOKE_ADMIN_SESSION`（Cookie 值本身）和 `SMOKE_ADMIN_ID`。两条测试入口需从 Node01 的 HTTPS 回环可访问。缺少会话、已有旧码、目标不匹配或停启 dry-run 失败会停在暂停服务之前。

四个后端角色归零且旧 Pod 退出后，再执行只读预检。迁移锁内再次确认候选号与旧码数据，检查数据库仍无其他客户端会话后执行。业务验收生成一个专用测试码、兑换一天并回读核销状态。0028 已提交或迁移结果未知时，保持四角色暂停，由负责人核对实际状态。当前实际暂停、迁移和 HTTPS 验收由负责人在维护窗口发起。

工作流、权限和宿主校验见 [ACK 发布说明](../../deploy/k8s/test-workflow.md)。发布计划、迁移和恢复约定见[标准发布](standard-release.md)。已完成的历史验收见[验收记录](../acceptance/standard-release.md)。
