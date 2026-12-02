# Auth elon 通知接入

Server development/test 验证码由 Auth 的 huahuo-server 项目投递到 elon；机器人和签名凭据由 Auth 管理。正式环境继续使用阿里云短信。公开 API、票据模式、冷却和登录隔离不变。

## 验证

- 传输测试先复现缺少 Auth 适配器、凭据诊断未遮蔽和多字节预算错误，再修复验证。请求只带 `{text}` 和验证码请求 ID；必须收到有效 deliveryId；结果未知不重发。
- 类型、Lint、构建及 1,278 项单元/契约测试通过。独立临时 PostgreSQL/Redis 升级和集成 506 项通过，7 项原有可选测试跳过；随后补充 Auth 未确认投递的真实 PG 回归，最终结果以 CI 为准。测试不继承真实 .env，不调用实际短信、模型或 OSS。
- CodeGraph CLI 在本 worktree 不可用，已用源码核对 config → SMS provider → IdentityService 的调用和错误路径。只读核对当前 Flutter `_readDetailParts` 支持列表与创作/编辑映射；本通知改动不改变客户端 API。

## 实际成功基准

准备初期查到 API/Worker/Scheduler 与 Admin 为不同历史版本。工作期间并行发布已完成 recorder 等完整 test 更新及 ACK 自动发布验收；再次读取宿主成功记录，实际版本为 **19ee50f**。本期以此刷新计划，只包含通知切换：没有 SQL、任务格式或公开 API 变更，不重复执行已经完成的 0009–0014。

初稿基于旧混合版本时保留不兼容标记。同步新的实际成功版本后，累计变更只剩通知配置和内部传输：新地址预先加到既有 API Secret，旧键保留到旧进程退出，配置快照同时供前后版本读取；可使用现有自动发布，不再需要另做完整业务维护交接。计划冲突仅在 plan.json，解决时保留已完成发布事实，并按最新成功版本重建本期通知清单。

## ENV 与恢复

| 变量 | 角色 | 操作 | 要求 |
| --- | --- | --- | --- |
| HUAHUO_MESSAGE_URL | API | 新增 | development/test 使用；本期 test 必填，Auth 的 huahuo-server → elon 地址。已私下准备到既有 API Secret；配置脚本检查作用域，精确值与 Auth 私密来源核验 |
| SMS_FEISHU_WEBHOOK_URL | API | 停用 | 新代码不读；旧进程退出后移除 |
| SMS_FEISHU_SIGNING_SECRET | API | 停用 | 新代码不读；旧进程退出后移除 |

旧键在切换完成前保留，不能先删再重启旧代码。目标健康及通知通道通过后清理旧键；若需要恢复旧应用，须同时恢复与旧应用匹配的私密配置，不能仅改镜像后让 API 意外切换到真实短信。域名入口和证书仍由宿主独立管理，不写入本仓库。
