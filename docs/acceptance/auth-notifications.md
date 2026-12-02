# Auth elon 通知接入与 test 发布准备

Server 的 development/test 验证码由 Auth 的 huahuo-server 项目投递到 elon；签名和机器人凭据只留在 Auth。正式环境仍使用阿里云短信。公开 API、票据模式、冷却和登录隔离不变。

## 验证

- 隔离传输测试先复现缺少 Auth 适配器、URL 凭据诊断未遮蔽及多字节文本预算问题，再修复验证。请求只带 `{text}` 和验证码请求 ID；验证 deliveryId；结果未知不重发。
- 类型、Lint、构建通过。全量单元/契约 1,277 项通过；其后新增凭据诊断用例和配置调整，最终提交前重跑并以 CI 为准。
- 独立临时 PostgreSQL/Redis 升级演练及集成测试 506 项通过，7 项现有可选搜索测试跳过。测试不读取真实 .env、不访问实际短信、模型和 OSS。
- CodeGraph CLI 在本 worktree 不可用，使用实际源码核对 config → SMS provider → IdentityService 调用和错误路径。
- 只读核对当前 Flutter `_readDetailParts`：支持详情 parts 列表，创作/编辑旧映射继续读取；未据此承诺全部历史客户端兼容。已有详情 API 文档同步证据见 contract-compatibility.md。

## 实际目标与交接

目标为已有 test ACK。成功记录显示 API、Worker、Scheduler 为 b7b428d，Admin 曾独立更新到 7bfe4e6；本期计划以实际业务运行基准整理累计变更，维护操作仍逐角色核对精确镜像和 Deployment generation。

数据库只读账本已经包含 0001–0014，9–14 校验和与本期冻结 SQL 一致。发布仍保留迁移阶段：完整账本一致且 pending=[] 时无需执行 DDL，调用现有迁移器与 shared-runtime-grants 投影，再以实际 huahuo_normal 核验 `deploy/k8s/verify-shared-runtime-grants.sql`；不清库、不改历史 SQL。隔离库的逻辑角色验收与 ACK 共用运行账号验收分开。

累计候选包括录音卡、链接提取/纲要、轮播图等已有 test 改动。新任务种类不能由旧 Worker 接手；详情 parts 响应和配置也存在交接要求。因此四项 compatibility 继续 false，普通自动更新和 release:check 应拒绝，不能通过改标记绕过。维护顺序为：预检全部角色、确认目标及共享队列消费者 → 停止旧 API/Scheduler 和消费者、等待已接工作退出 → 核对迁移并投影运行权限 → 核对数据库 → 启用新 Worker/Scheduler，再恢复 API/Admin → 健康与只读业务冒烟、记录实际四角色结果。失败保留已经完成的迁移，未知结果先查原调用，不直接重发。

Node01 只读检查未发现旧 Server Docker 容器；ACK、其他节点/本地共享队列消费者及未终态回调仍须在实际切换前核对。未完成目标发布前不能把隔离测试和配置准备称为已上线。

## 配置

| 变量 | 角色 | 操作 | 要求与准备 |
| --- | --- | --- | --- |
| HUAHUO_MESSAGE_URL | API | 新增 | development/test 使用；本期 test 必填，Auth 的 huahuo-server → elon 项目地址，私下准备到既有 API Secret；配置断言检查作用域，精确来源在线上私密核验 |
| SMS_FEISHU_WEBHOOK_URL | API | 停用 | 新代码不读取，切换后从运行配置移除 |
| SMS_FEISHU_SIGNING_SECRET | API | 停用 | 新代码不读取，签名只由 Auth 管理，切换后移除 |

完整 test 继承的 OSS、录音与纲要配置清单仍保留在 plan.json；可选外部凭据没有配置时按原功能开关行为处理，不在验收中调用真实付费服务。配置断言为本期 `verify-config.mjs`。宿主域名入口与证书继续独立管理，不写入本仓库。
