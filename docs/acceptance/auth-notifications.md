# Auth elon 通知接入

Server development/test 验证码由 Auth 的 huahuo-server 项目投递到 elon；机器人和签名凭据由 Auth 管理。正式环境继续使用阿里云短信。公开 API、票据模式、冷却和登录隔离不变。

## 验证

- 传输测试先复现缺少 Auth 适配器、凭据诊断未遮蔽和多字节预算错误，再修复验证。请求只带 `{text}` 和验证码请求 ID；必须收到有效 deliveryId；结果未知不重发。
- 类型、Lint、构建及 1,278 项单元/契约测试通过。独立临时 PostgreSQL/Redis 升级和集成 506 项通过，7 项原有可选测试跳过；随后补充 Auth 未确认投递的真实 PG 回归，最终结果以 CI 为准。测试不继承真实 .env，不调用实际短信、模型或 OSS。
- CodeGraph CLI 在本 worktree 不可用，已用源码核对 config → SMS provider → IdentityService 的调用和错误路径。只读核对当前 Flutter `_readDetailParts` 支持列表与创作/编辑映射；本通知改动不改变客户端 API。

## 实际成功基准

本期以再次读取的实际成功版本 **63d3d75** 为基准。此前完整 test 维护发布及自动发布验收已完成；随后并行 FunASR ACK/VPC 更新也已成功。本期仅包含通知切换，没有 SQL、任务格式或公开 API 变更，不重跑已应用迁移。

同步 test 时仅 plan.json 有冲突。解决时保留已完成的业务/VPC 发布与代码，以最新实际成功版本重建通知清单。HUAHUO_MESSAGE_URL 已预先加入既有 API Secret，旧键保留到旧进程退出；配置快照同时供前后版本读取，因此继续使用已接通的自动发布流程。

## ENV 与恢复

| 变量 | 角色 | 操作 | 要求 |
| --- | --- | --- | --- |
| HUAHUO_MESSAGE_URL | API | 新增 | development/test 使用；本期 test 必填，Auth 的 huahuo-server → elon 地址。已私下准备到既有 API Secret；配置脚本检查作用域，精确值与 Auth 私密来源核验 |
| SMS_FEISHU_WEBHOOK_URL | API | 停用 | 新代码不读；旧进程退出后移除 |
| SMS_FEISHU_SIGNING_SECRET | API | 停用 | 新代码不读；旧进程退出后移除 |

旧键在切换完成前保留，不能先删再重启旧代码。目标健康及通知通道通过后清理旧键；若需要恢复旧应用，须同时恢复与旧应用匹配的私密配置，不能仅改镜像后让 API 意外切换到真实短信。域名入口和证书仍由宿主独立管理，不写入本仓库。
