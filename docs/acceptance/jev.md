# Jev 公共调用入口本地验收

2026-12-18 · [接口、配置和限流规则](../jev-lib-design.md)

## 结果

- Node 26.11.0、pnpm 10.15.1。类型检查、后端 TypeScript 构建和改动文件 ESLint 通过。Compose 不展开环境值检查，确认仅 API Server 和 Worker 引用 TypeSafe 密钥。
- `pnpm test` 通过 128 个文件、1,721 项单元和契约测试。其中 [Jev 单测](../../tests/unit/jev.test.ts) 使用模拟 Redis 和 HTTP，验证混合题、响应投影、字段约束、超时与错误、过期许可及结算失败。[内部契约](../../tests/contract/internal-services.test.ts)确认隐藏 OpenAPI、公共路径不存在，无工作负载身份验证器时不注册服务专用路径。
- `node scripts/integration.mjs --jev` 通过 [11 项 Jev 集成测试](../../tests/integration/jev.test.ts)。使用本机 Docker 独立临时 PostgreSQL 和 Redis，按测试成功基准 9e8e32d 演练 0063 到 0063，首次和重复执行均无待迁移项。结束后清理本轮临时资源。无新增迁移，没有访问开发库。

## 共享配额验证

[四个独立进程](../../tests/integration/jev-process.ts)共用 Redis 中同一组织标识，各自使用不同测试密钥。两个 API 进程执行 Fastify 内部请求，两个 Worker 进程使用真实任务租约校验后调用 JevService。每个进程提交三个长短不同的请求，发送到同一本地 HTTP 替身。Worker 测试覆盖任务调用入口，不启动 BullMQ 消费循环。

| 检查项 | 实测断言 |
| --- | --- |
| 组织额度 | 测试给定 5 RPS、2,000 TPS、预留 20%。逐个检查 12 条 Redis 放行时间，任一滚动一秒最多 4 次、预留不超过 1,600 token |
| 速率和并发 | 相邻放行至少相隔 250 ms，长请求按预留量延长间隔。HTTP 替身观测峰值并发恰好为 2，12 次全部完成 |
| 竞争与恢复 | 32 次并行申请、低于 1 RPS、单用户上限、下调版本切换、迟到结算、重复释放、遗留租约超时回收和低估补记 |
| 失败隔离 | 真实 Redis 连接断开、独立测试键部分丢失及完全丢失均拒绝新请求。模拟上游 429、529 验证共享冷却、Retry-After、单次探测及重试上限 |
| 鉴权与取消 | 真实会话撤销、无效任务执行权、伪造服务头被拒绝。服务身份验证器用替身。验证队列满、排队取消、调用中取消和超时后租约保留 |

CodeGraph 在当前工作树复查 API 和 Worker 装配、内部注册、限流与上游适配器。只读检查同级 App 的 `lib`，未发现 Jev 调用。未修改 App、公开接口或 Agent。没有发送真实用户数据或调用 TypeSafe 付费服务。上述数据仅证明测试配置下的限流行为，无法证明真实模型质量、官方 token 计数或网络延迟。

## 测试发布停用检查

`20261218-jev-disabled` 仅滚动 Worker 与 API Server。两个角色的配置预检均要求 `TYPESAFE_API_KEY` 与 `JEV_QUOTA_SCOPE` 为空。已分别验证两个变量中的任意一个非空均被拒绝。隔离环境中关闭 Jev 后，就绪检查为 200，有效用户会话访问内部 Jev 接口返回 503 `JEV_NOT_CONFIGURED`，上游替身收到零次请求。后续启用需要单独更新配置和相应发布检查。
