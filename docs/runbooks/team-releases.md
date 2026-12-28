# 团队发布

测试发布由受保护 `main` 上的工作流执行。测试候选和发布清单随 PR 合入 `test`。操作步骤见[测试服务器发布](test-server-release.md)。

## 分支与环境的含义

- `main` 是受保护的发布控制分支。
- `test` 只提供验证用业务代码和测试执行清单，允许含有其他版本的内容。
- 测试／生产环境是部署目标及各自配置，不是分支名称；正式生产尚未接入，不能从 main 的存在推定生产已部署。

版本和热修从 main 切出。AI 根据已审记录选择所属版本，任务 PR 只进该版本。所有人都可提 PR。原版本或热修分支送测后保留，最终从同一个原分支向 main 提 PR。

已登记的版本分支使用 GitHub 的 PR、合并前更新分支并通过 `Server CI`和禁止强推规则。`versions/` 下的名字自动匹配，例如 `versions/spring`。使用其他名字时，由仓库 owner 在[版本分支规则](https://github.com/kyriswu/huahuo-server/rules/30677803)追加该原分支的完整名称。GitHub 按分支规则执行保护。单项热修可以直接从 main 建立修复分支，再走送测、独立 CI 和本人主线确认。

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
2. 确认来源与清单。允许直接送测时优先取原分支。若最新 test 未被包含或清单基准不同，从 test 建临时送测分支，合入原 SHA 并单独审查测试清单。拒绝把 test 并回原分支。确认能保留原分支和提交历史再对送测 PR 用原生 Auto-merge。控制变更与 Skill 先由 owner 审核合入 main。
3. 核对合并提交的 push CI 和 `release:review` 输出。兼容项存在 `false` 的候选应先完成发布前置条件。
4. 按[测试服务器发布](test-server-release.md)完成 ACK 切换与验收。CI 结果和发布结果分别记录。

### 飞书检查与发布通知

受保护 `main` 上的「发送飞书通知」统一处理花火服务端的 Actions 消息。PR 和测试分支的代码检查完成后发检查卡片。测试发布单独发状态卡片，区分等待维护窗口、发布成功和失败。两类卡片按提交短 SHA 对照。

发布状态以「发布到测试环境」同一次运行的校验结果为准。Node01 记录部署并通过原发布命令返回回执，Actions 核对公网入口后，由「发送飞书通知」投递结果。卡片按原运行 ID 和运行次数去重。

飞书的投递回执在通知运行中查看。发送超时且结果未知时，先查群内消息和原投递回执，再决定是否重跑通知。

## main 的自动准备与生产门禁

### 原分支提案

业务 PR 限原版本或热修分支。逐项核对已审范围、来源与基准 SHA、送测 PR、test 合并 SHA、对应 push CI、部署回执、实际服务镜像、公网及业务验收。详见[发布 Skill](../../.agents/skills/huahuo-release/SKILL.md)。混合测试或无法证明完全一致时，另行独立验证原候选。缺少证据先暂停。

### Harness 的操作入口

1. 在测试 Harness 的「发布管理 → 版本管理」按任务范围选择路径。团队自行决定是否拆分任务及关联 PR。两种类型共用一套验收和提案条件，已填写的 PR 必须确实合入原分支。
   - 整期版本从 main 建立一个共享版本分支。登记任务、依赖和验收条件，团队成员可以复制任务说明给 AI。每项任务向这个版本提 PR，合入后回填编号。
   - 单项热修从最新 main 切一个修复分支。修好后选择「热修」，登记修复分支和验收条件。
2. 点击「冻结并送测」记录源提交和当前 main。GitHub 云端工作流准备测试 PR。直接送测需要原分支包含最新 test 且清单使用测试实际基准，否则仅在送测分支合入两方提交并调整测试清单基准。测试 PR 使用自身 CI、清单审查及现有 ACK 发布。业务冲突或未部署的累计改动需要按完整差异人工整理测试 PR。
3. 测试部署和公网校验通过后，按任务清单体验本期功能。在版本页选择送测 PR 并核对测试提交，点击确认可交付。中途联调可以停留在送测阶段。再次修改时退回开发、更新任务及清单并重新送测。
4. [版本分支送测与主线提案](../../.github/workflows/version-promotion.yml)从受保护 main 读取已登记候选。它核对每个任务 PR 的归属、实际合并历史、送测树和部署证据，在独立 GitHub Runner 上对原提交跑完整 CI，通过后从原分支向 main 提案。在「主线合并」核对 PR、验收和本 PR 的 CI，再由 owner 本人点击合并。历史记录见「操作记录」。
5. 新流程使用 `SERVER_VERSION_RELEASE_ENABLED=true` 才能写入。在 main 选 `preview` 可立即只读预览，`advance` 可立即处理。正常测试发布完成会唤起流程，半小时的定时任务接续之后提交的业务验收。暂停时设为 `false`。旧预览只接受手动只读请求。Huahuo Harness 的 App 凭据沿用 `server-promotion` 环境。工作流优先读 `SERVER_HARNESS_CLIENT_ID` 和 `SERVER_HARNESS_PRIVATE_KEY`，兼容之前的变量和密钥名。仅传递此 App 的密钥，缺失时在发起 GitHub 写入前停止。
6. 主线或来源变化时，先把新 main 合回版本，重新冻结与验收。已有开放 PR 会复用，同一提交的已关闭提案由团队处理。生产仍使用既有独立审批。

owner 合入 main 后，main push CI 成功自动触发「生成主分支发布摘要」。只复核准确 CI/main SHA 并生成 plan id、角色、迁移数量和配置键摘要，不输出真实配置值。生产尚未接入：基准仍未初始化，不取得生产身份、执行生产迁移或更新容器。

后续接入生产时，真实发布执行器仍须经过 production 环境的 owner 审批。

## 共享资源与进度

本地开发与测试服务共用数据库及云资源，本地结构变更会立即影响测试旧服务，须先确认兼容。迁移阶段始终保留：核对编号和 checksum 后，无 pending 显示“无需执行”，有 pending 执行已审 SQL，差异则停止。不得改历史 checksum 或清空共享库来消除冲突。CI 使用独立临时 PG/Redis，不调用真实付费业务。

进入远端发布后显示五阶段：**1 预检（含构建、配置）→ 2 迁移 → 3 迁移验收 → 4 容器切换退出 → 5 冒烟清理**。此前的源分支、CI、checkout 或 OIDC 校验失败显示在对应 Actions 步骤，远端发布尚未开始。收到阶段记录后的失败结果列出已完成 N/5、当前失败阶段和未执行项；仅有终态证据时只做终态复核，不补造阶段通过记录。`OK_WITH_FORCED_DRAIN` 明确表示发生过到期强退，不代表旧工作全部自然完成。

失败或超时先查本次调用及实际服务状态，不直接重复触发。详细迁移、配置、退出和恢复规则见[标准发布](standard-release.md)；接口与实际验证边界见[测试服务器发布](test-server-release.md)和[验收记录](../acceptance/standard-release.md)。
