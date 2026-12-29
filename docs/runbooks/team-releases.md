# 团队发布

测试发布由受保护 `main` 上的工作流执行。测试候选和发布清单随 PR 合入 `test`。操作步骤见[测试服务器发布](test-server-release.md)。

## 分支与环境的含义

- `main` 是受保护的发布控制分支。
- `test` 只提供验证用业务代码和测试执行清单，允许含有其他版本的内容。
- 测试与生产分别以各自最近的成功发布回执为基准。

团队自行选择分支和任务划分。成员使用自己的身份向 `test` 或 `main` 提 PR。发布范围以目标环境最近一次成功部署到候选提交的累计差异为准。仅合并的业务改动仍在下一次发布范围内。若先合入 Worker 再修 API，清单应覆盖两个服务。发布前完整撤回 Worker 改动时，只需列出 API。已执行的迁移继续保留。

## 权限与当前状态

| 操作 | 已保存的权限限制 |
| --- | --- |
| 合入 `test` | 团队按已配置的 PR 和 CI 规则合并 |
| 发布测试 | 合并提交通过 Server CI 和发布检查后由 `test` 环境的 OIDC 身份执行 |
| 合入 `main` | 只有 owner |
| 生产发布 | 人工发起，必须 owner 批准 |

main/test 分支规则已保存并通过 API 回读。main 的原规则仍要求 PR、strict `Server CI`、禁止删除/强推且无 bypass；独立的 owner-update 规则只给本仓库 owner 管理员 PR-only 例外。这个例外只针对 update 限制，不绕过原来的 PR 或 CI，owner 也须走满足检查的 PR。test 要求 PR、strict `Server CI`、禁止删除/强推且无 bypass，团队可按 PR 合并。

`test` 和 `production` 两个 environment 均只允许 `main` 分支，管理员绕过已关闭。Production reviewer 为 `kyriswu`，允许本人发起后本人批准。

上述权限配置尚未用真实协作者账号做拒绝操作的反向实测。历史验收证据见[手动发布验收](../acceptance/manual-release.md)。

## 发布 Skill 审核保护

`.github/CODEOWNERS` 只指定 `/.agents/skills/huahuo-release/` 与 `/.github/CODEOWNERS` 归 `@kyriswu` 审核，没有把 `.agents/skills/` 整体设为专属。新增其他 Skill 与普通业务代码不增加 owner 审核要求。

配套规则 `release-skill-owner-review` 面向 main/test，要求 Code Owner 审核、推新提交后旧审核失效，通用审批人数为 0；它与原有 PR、CI、禁止强推规则叠加。仅 kyriswu 本人允许通过 PR 操作这条新增审核规则，避免自己发起的 PR 无法自己审批；命令行直推不在此例外中，原有 CI 仍不可绕过。规则文件也受自身保护。规则保存与 CODEOWNERS 合入目标分支后共同生效，不能仅凭文件存在宣称权限已启用；尚未使用真实协作者做拒绝测试。

## 发布测试版本

1. 用测试环境实际成功 SHA 整理本期影响，准备 release plan 与 PR 上线清单。业务、SQL、ENV 变化必须修改 `scripts/release/plan.json`；计划更新表达本次需要发布，原数据库/配置/兼容验收仍执行。
2. 按现有测试流程提 PR。测试清单需要单独调整时，在测试分支上处理，保留原分支。
3. 核对合并提交的 push CI 和 `release:review` 输出。兼容项存在 `false` 的候选应先完成发布前置条件。
4. 按[测试服务器发布](test-server-release.md)完成 ACK 切换与验收。CI 结果和发布结果分别记录。

### 飞书检查与发布通知

受保护 `main` 上的「发送飞书通知」统一处理花火服务端的 Actions 消息。PR 和测试分支的代码检查完成后发检查卡片。测试发布单独发状态卡片，区分等待维护窗口、发布成功和失败。两类卡片按提交短 SHA 对照。

发布状态以「发布到测试环境」同一次运行的校验结果为准。Node01 记录部署并通过原发布命令返回回执，Actions 核对公网入口后，由「发送飞书通知」投递结果。卡片按原运行 ID 和运行次数去重。

飞书的投递回执在通知运行中查看。发送超时且结果未知时，先查群内消息和原投递回执，再决定是否重跑通知。

## main 的自动准备与生产门禁

开发者按[发布 Skill](../../.agents/skills/huahuo-release/SKILL.md)在本机检查来源、差异和上线影响，附验证结果向 main 提 PR。Owner 在 Harness 核对 PR 和 CI 后确认合并。

Owner 在 Harness 可选「仅合并」或「合并并发布」。两者都会在 main push CI 成功后生成发布摘要。选择「合并并发布」时，Harness 会为对应提交确认待处理的 production 审批。正式工作流与成功回执见[正式 Server 发布](production-server-release.md)。

## 共享资源与进度

本地开发与测试服务共用数据库及云资源，本地结构变更会立即影响测试旧服务，须先确认兼容。迁移阶段始终保留：核对编号和 checksum 后，无 pending 显示“无需执行”，有 pending 执行已审 SQL，差异则停止。不得改历史 checksum 或清空共享库来消除冲突。CI 使用独立临时 PG/Redis，不调用真实付费业务。

进入远端发布后显示五阶段：**1 预检（含构建、配置）→ 2 迁移 → 3 迁移验收 → 4 容器切换退出 → 5 冒烟清理**。此前的源分支、CI、checkout 或 OIDC 校验失败显示在对应 Actions 步骤，远端发布尚未开始。收到阶段记录后的失败结果列出已完成 N/5、当前失败阶段和未执行项；仅有终态证据时只做终态复核，不补造阶段通过记录。`OK_WITH_FORCED_DRAIN` 明确表示发生过到期强退，不代表旧工作全部自然完成。

失败或超时先查本次调用及实际服务状态，不直接重复触发。详细迁移、配置、退出和恢复规则见[标准发布](standard-release.md)；接口与实际验证边界见[测试服务器发布](test-server-release.md)和[验收记录](../acceptance/standard-release.md)。
