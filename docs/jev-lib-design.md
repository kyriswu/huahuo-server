# Jev 公共调用入口设计

2026-12-18 · 已实现 · 使用隔离 PostgreSQL、Redis 和本地模型替身验证，未接入真实付费账号

**把 Jev 封装为一个支持多问题的 `jev.evaluate()`。** Server 和 Worker 在进程内调用。Agent 及其他受信服务通过 API Server 的内部 HTTP 接口调用同一实现。新增一个判断场景时，调用方只需定义问题和处理结果，无需新增 Server 路由、获取 TypeSafe 密钥或依赖本仓库代码。

## 1. 调用链与职责

```text
Server 业务模块 ─────────────────────────┐
Agent / 其他服务 → 内部路由 → 身份与授权 ─┤
                                        ├→ jev.evaluate → 库内统一限流 → TypeSafe → Jev
Worker 任务 → 任务归属与执行权校验 ───────┘
```

图中各进程共用代码，各自装配实例。只有实际执行推理的 API Server 和 Worker 需要上游凭据。首版复用 Redis，不新增运行角色、数据库表、持久化队列或独立 npm 包。若以后要求只有一个进程能持有密钥，可以将 Worker 的执行方式换成内部 HTTP，业务调用签名保持一致。

| 实现位置 | 责任 |
| --- | --- |
| `src/lib/jev/index.ts`、`contracts.ts` | 导出 `createJevClient`、问题和答案类型、校验规则、稳定错误类型。客户端校验输入，统一调度每次发送并按原问题校验答案。与 Fastify、数据库和用户身份解耦 |
| [Redis 协调脚本](../src/lib/jev/redis-limiter.ts) 和 [WorkGate](../src/lib/work-gate.ts) | 库内部维护组织级请求速率、token 预算、在途并发、排队与冷却。生产工厂强制装配，业务方不能替换或关闭 |
| `src/integrations/jev/client.ts` | 唯一了解 TypeSafe 端点、Bearer、模型版本及上游字段的适配器。通过现有 [ServiceHttpClient](../src/integrations/http-client.ts) 发请求 |
| `src/modules/jev/service.ts` | 向业务注入 `jev`，即 `JevService` 实例。其 `evaluate(context, input, options)` 负责业务授权和用户或服务配额，再调用库的 `client.evaluate(input, options)`，记录用量并映射错误 |
| `src/modules/jev/internal-routes.ts` | 将可信身份和请求体交给 Service，返回项目标准响应。经 [registerInternalRoutes](../src/http/internal-routes.ts) 注册 |
| [API Server](../src/apps/api-server.ts)、[Worker](../src/entrypoints/worker.ts) | 注入配置、适配器和 Service。单测注入替身 |

**哪些问题值得问、多少概率才执行、失败后如何处理，归调用方决定。** 例如 Agent 可将意图判断放在自己的代码里，低置信度时继续追问。多个调用方需要完全相同的判断时，再将问题定义及版本收回所属业务模块。公共库不读取资产、不执行工具、不写业务结果，也不自动切换到其他模型。

## 2. 一次调用能做什么

[服务工厂](../src/modules/jev/service.ts)在 API Server 与 Worker 各装配一次。API 业务传入已认证的 `Scope`，调用 `jev.evaluate(scope, input, { signal })`。Worker 调用 `jev.evaluateTask(attempt, input, { signal })`，通过现有任务事务校验租约、用户及工作区，释放事务后申请共享额度。两者都可传入更短的 `timeoutMs`。任务提交时仍由所属业务负责版本及租约校验。现有业务未自动切换模型。

按 [TypeSafe 模型介绍](https://typesafe.ai/blog/introducing-system-one-models-and-jev) 和 [System One 契约](https://docs.typesafe.ai/api/system-one)，同一份 `state` 可一次提交多个独立问题，答案按问题名对应。示例只演示调用方式，不新增花火业务规则。

```ts
const input = {
  state: { message: '把这段会议记录整理成三条待办。' },
  questions: {
    intent: {
      type: 'choice',
      instructions: '用户希望执行哪种操作？',
      criteria: { extract: '提取待办事项', summarize: '概括主要内容', other: '其他或不明确' }
    },
    hasDeadline: { type: 'noul', instructions: '用户是否给出了完成期限？' }
  }
} as const

const { answers, model, usage } = await jev.evaluate(context, input, { signal })
// answers.intent.choice 推导为 'extract' | 'summarize' | 'other'
// answers.hasDeadline.noul 是 0 到 1 的数值
```

| 问题 | 首版输入 | 返回语义 |
| --- | --- | --- |
| `noul` | 一条是非判断 | `noul` 表示“是”的概率，无单独的 `confidence` |
| `choice` | 候选键与描述组成的对象 | `choice`、各候选的 `probabilities`、`confidence` |
| `score` | 从低到高排列的等级描述数组 | `score` 是从 0 开始的等级期望值，可为小数。保留 `legend`、各等级的 `probabilities`、`confidence` |

[置信度](https://docs.typesafe.ai/confidence)反映分布的集中程度。库不把它当作正确率，也不设置跨场景统一阈值。若 B 依赖 A 的答案，由调用方先取 A，再决定是否发起 B。同一请求内的问题相互独立。首版关闭需要额外启用的图片、`box` 与长上下文功能，详见[模型能力与版本](https://docs.typesafe.ai/models)。

### 类型与运行时校验

- `evaluate<const Q extends Questions>(context, input, options)` 返回 `Promise<JevResult<Q>>`。答案映射为 `{ [K in keyof Q]: AnswerFor<Q[K]> }`，其中 Choice 的候选键从 `criteria` 推导。HTTP 与本地调用共用 TypeBox Schema 和语义校验，避免进程内调用绕过约束。
- 首版 `state` 接受字符串、JSON 对象或数组。问题名使用短标识符，排除原型相关键。每题必填非空文本 `instructions`。Choice 要求 2–255 个具名文本选项，Score 要求 2–10 个文本等级。禁止未知控制字段，拒绝非有限数字、循环引用、超深或超大输入。当前本地限制为每次 1–32 题、内部请求和包含模型名的上游请求各 256 KiB、响应 1 MiB、嵌套深度 16。进程内按数据属性复制快照，拒绝代理、可枚举访问器和稀疏数组。这些是花火侧预算，字节限制不能替代模型的 token 限制。
- 校验答案键集合、题型、候选或等级集合、分数范围、概率及置信度范围、概率和的浮点误差、模型版本与非负整数用量。缺题、错题、未知候选或非法数值整次失败，禁止补默认答案。只投影已声明的返回字段。单次输入输出合计上限采用本地支持的最大秒预算 10 亿 token，超过时返回 `JEV_RESPONSE_INVALID`，避免异常数字写入 Redis。

## 3. 跨服务契约与授权

用户上下文入口为 **`POST /internal/v1/jev/evaluate`**。请求体与上例 `input` 的 JSON 相同，响应走 [Envelope](../src/contracts/envelope.ts)。以下是模拟响应，token 数和分值仅供展示。

```json
{
  "success": true,
  "traceId": "jev-example-001",
  "data": {
    "model": "jev-1.14.0",
    "answers": {
      "intent": {
        "type": "choice",
        "choice": "extract",
        "probabilities": { "extract": 0.94, "summarize": 0.05, "other": 0.01 },
        "confidence": 0.91
      },
      "hasDeadline": { "type": "noul", "noul": 0.03 }
    },
    "usage": { "inputTokens": 96, "outputTokens": 12 }
  }
}
```

| 场景 | 如何授权 |
| --- | --- |
| Server 同步业务、Agent 或其他受信服务代表用户 | 沿用[内部身份约定](runbooks/internal-auth.md)。HTTP 采用 `trusted-scope`，转发已认证的用户、会话、认证方式和 trace。Service 在短事务内执行 `assertScope`，结束事务后才调用上游 |
| Worker 后台任务 | 从已领取任务构造执行上下文。所属业务检查任务租约、归属和输入版本，提交前再次确认，禁止伪造会话 |
| 无用户的独立服务 | 使用专用 `POST /internal/v1/jev/service/evaluate`，复用相同请求和结果。只有在装配时显式注入 `verifyJevWorkload(socket)` 才注册该路由。验证器须验证连接身份并检查白名单，成功返回稳定服务名，否则拒绝。默认入口未配置该验证器，路径为 404。部署方须隔离用户身份头入口。不得用自报服务名、旧 ServiceKey 或缺失用户头触发降级 |

仅允许受信服务代码构造问题，用户内容放在 `state`。不将通用付费推理接口直接暴露给 App、公网或可任意生成参数的 Agent 工具。若某调用方不能保证问题来自受控代码，则只允许它传已登记的场景和输入，由 Server 构建问题。调用方在读取数据时完成资源权限校验和最小化，库不接受凭 ID 代查用户数据的指令。对外发送用户数据前需确认允许的数据类型和处理区域，[默认端点的处理区域可能变化](https://docs.typesafe.ai/models)。

## 4. Jev Lib 内部限流与并发控制

**每次发往 TypeSafe 的请求都必须先通过库内检查。** 调用方只提供输入、取消信号和可选的更短截止时间。Server、Worker、Agent 和未来的服务均无需实现节流、维护计数器或捕获 429 循环重试。上游适配器仅供库内部使用，禁止业务模块直接导入。新增调用路径时用依赖边界测试检查这一点。

### 4.1 配额来源与共享范围

[TypeSafe 官方说明](https://docs.typesafe.ai/models#rate-limits)按组织限制每秒请求数（RPS）及每秒 token 数（TPS），任一超限都可能返回 429。实际值从组织控制台获取。公开说明未列出通用的在途请求并发数、突发容量或精确计时算法。以下为花火主动采用的保护策略。

| 部署配置 | 含义 |
| --- | --- |
| `JEV_QUOTA_SCOPE` | 非敏感的组织配额标识。同组织的不同密钥、模型、角色、部署副本和滚动发布版本共享同一个标识 |
| `JEV_RPS_LIMIT`、`JEV_TPS_LIMIT` | 本系统获分配的官方额度。若组织另有绕过本库的用量，须先为其划出额度 |
| `JEV_MAX_IN_FLIGHT` | 组织范围内全部在途请求的总上限。如合同或控制台另有限制，取不超过该限制的值。否则从低并发开始，按照压测结果调整 |
| `JEV_QUOTA_HEADROOM` | RPS 与 TPS 的安全余量，默认预留 20%，可按实测调高。并发上限单独设置 |
| `JEV_QUOTA_REVISION` | 正整数，默认 1。变更 RPS、TPS、余量、并发或调用方上限时递增。首次使用新版本会阻止旧版本继续放行，同版本不同配额也会拒绝。回退配置须使用更高版本。新版本重置预估倍率，旧版本迟到结算只补记差额，不更改新倍率。窗口、冷却与存量租约保留 |
| `JEV_PRINCIPAL_RPS` | 可选的每用户或每服务秒级上限。Worker 有用户归属时与该用户的同步请求共用 |
| `JEV_TIMEOUT_MS`、`JEV_MAX_QUEUED` | 总时限默认 10,000 ms，每进程额外排队上限默认 64，可设为 0 |

[环境模板](../.env.example)中 `TYPESAFE_API_KEY` 和 `JEV_QUOTA_SCOPE` 均为空时停用，已授权的调用返回 503 `JEV_NOT_CONFIGURED`。启用时必须同时提供密钥、组织标识、固定版本的 `JEV_MODEL`、RPS、TPS 和全局并发。任何必填项不完整都会阻止相关角色启动。[Compose](../compose.yaml) 只向 API Server 与 Worker 注入这些参数。

所有共享额度的实例使用同一 `REDIS_QUEUE_URL` 协调域和 `jev:{quotaScope}:*` 键组，不能按进程、API Key、发布槽位或模型重开一份预算。不同环境若无法共用 Redis，先静态拆分 RPS、TPS 和并发，分配之和不得超过组织可用值。额度参数集中配置并校验版本，缺失或冲突时阻止新增发送。密钥轮换不重置计数，降低额度时等待现有占用自然降到新上限内。

### 4.2 一次请求如何获得发送许可

1. **先估算，再排队。** 校验数据并固定最终请求体，估算整份 `state`、全部问题、候选项及协议开销。优先使用与当前模型匹配且已验证的计数方法。没有可靠计数器时，首版用完整 UTF-8 字节数加每题和固定开销保守预留，另留输出预算，按实际限额口径校准。该估算不能证明精确 token 数。单次预留超过有效秒预算时立即返回 `JEV_REQUEST_OVER_BUDGET`，不永久排队、不擅自拆题。
2. **短时等待。** 每个进程用有界内存队列限制等待人数，使用 [WorkGate](../src/lib/work-gate.ts)。本地排队、数据库授权、共享额度等待、上游读取和等待结算共用一个总时限。等待期间不占用上游并发槽，取消立即出队。队列已满或剩余时间不够时直接返回本地繁忙，禁止另起后台请求。
3. **全局原子检查。** 参考[现有 Redis 协调脚本](../src/lib/document-parser-machine/redis.ts)，由一个 Lua 脚本读取 Redis 时间、清理过期记录、检查冷却截止时间、发送间隔、最近一秒的请求数和预留 token 总量，以及在途租约数。全部通过才一次写入速率记录和唯一并发租约。任一条件不满足均不扣额度，返回最早可重查时间。库在该时间后加少量随机延迟，重新竞争许可。
4. **平滑发出。** 用滚动一秒窗口避免整秒边界双倍突发，并按请求成本拉开发送间隔。设有效速率为 `R` 和 `T`，本次预留为 `n`，下一次至少间隔 `max(1/R, n/T)` 秒。低于 1 RPS 时靠跨秒间隔控制，窗口允许单次请求。许可仅供本次立即发送。本地出队后先验证用户会话或任务执行权。若申请共享额度时发生等待，或本次为补发，取得许可后再用短事务复核。授权失效、取消、超过时限或本次申请到发送前超过 100 ms 时，释放未用的并发槽，保留已扣速率额度。
5. **分别结算速率和并发。** 响应读完后按唯一租约释放并发槽，重复释放无效。速率记录保留到滚动窗口结束，提前完成不返还。用 `usage` 校验预留，发生低估时原子补记差额、暂停后续发送并上调预留系数，迟到的差额从发现时起保留一秒。超时、断连或进程退出时保留未知用量，并发租约保留至上游最长等待时间加保护期后过期，避免立即复用仍可能在执行的槽位。

例如，假设组织分配给本系统 10 RPS、10,000 TPS，预留 20% 后按 8 RPS、8,000 TPS 放行，并发另设为 3。一次预留 2,000 token 后，下一次至少等 250 ms。即使请求数尚有余量，第 4 个同时在途的请求也必须等待。以上数字仅用于演算。

### 4.3 上游反馈、故障和观测

- **429 与 529。** 按[官方错误说明](https://docs.typesafe.ai/api/errors)，前者表示额度超限，后者表示上游过载。库内部将冷却截止时间写回同一配额域，取已有值与新值的较晚者。至少遵守有效的 `Retry-After`，缺失时指数退避并加随机抖动。冷却后先允许一个探测请求，成功后逐步恢复到配置上限。重复 429 时下调有效速率，重复 529 时收紧并发，所有副本共享调整结果。
- **重试只在库内执行。** 仅对明确的 429 或 529，在冷却结束且总时限允许时最多补发一次，重新申请全部额度。上游适配器、HTTP 调用方和任务框架不对同一次调用叠加自动重试。结果未知的超时和断连不重放。收到 200 后正文断流也属于结果未知。过期租约或未确认写入冷却期时停止补发。完整答案已校验通过后，结算失败或等待结算超时记录 `settlement_failed`，仍返回该答案。
- **协调故障时停止发送。** Redis 不可用、脚本执行结果未知或共享状态异常时返回 `JEV_LIMITER_UNAVAILABLE`，禁止降级到每进程独立放行。若检测到状态丢失，恢复前先等待原有窗口、可能仍在途的租约及已知冷却期结束，再从低速探测恢复。
- **分别观测本地拦截和官方拒绝。** 记录排队耗时、拒绝原因、滚动 RPS、预留与实际 token 差值、在途数、冷却时长以及上游 429 和 529 次数。上游 429 记录为告警日志，核对额度、外部流量及估算偏差。目标为正常负载下上游 429 为零。外部共用额度、网络抖动、计数误差和官方动态调额均可能造成偏差。

## 5. 上游调用和失败语义

首版选择直接调用 [`POST https://api.typesafe.ai/v1/systemone`](https://docs.typesafe.ai/api/system-one)，发送 `{ model, state, questions }`。沿用项目现有传输层的超时、取消、禁止重定向、响应大小限制和追踪，避免再叠加一层 [官方 SDK](https://docs.typesafe.ai/sdk/javascript) 的默认重试。模型与密钥由部署配置注入，使用 `TYPESAFE_API_KEY`、`JEV_MODEL` 和 `JEV_TIMEOUT_MS`。生产固定经评估的模型版本，按实际返回版本观测。调用方不能传入上游 URL、认证头、模型或实验开关。

| 情况 | 内部 HTTP 与错误码 | 调用方处理 |
| --- | --- | --- |
| 身份无效或无权限 | 401 / 403，沿用项目身份错误 | 停止，不调用上游 |
| 参数非法、超出上下文或请求体过大 | 400 `JEV_INPUT_INVALID` / 413 `JEV_INPUT_TOO_LARGE` | 修改输入，禁止静默截断 |
| 单次请求超过有效秒预算 | 413 `JEV_REQUEST_OVER_BUDGET` | 减少输入或问题数量 |
| 本地队列已满或无法在时限内取得许可 | 429 `JEV_QUEUE_BUSY` | 本次未发出，结束调用 |
| 共享限流状态不可用 | 503 `JEV_LIMITER_UNAVAILABLE` | 停止发送并告警 |
| 库内处理后仍被上游限流或过载 | 429 `JEV_RATE_LIMITED` / 503 `JEV_OVERLOADED` | 业务降级或提示稍后再试 |
| 配置缺失、上游凭据失效 | 503 `JEV_NOT_CONFIGURED` / `JEV_PROVIDER_AUTH_FAILED` | 运维告警，避免触发用户重新登录 |
| 响应不合法、未识别协议错误 | 502 `JEV_RESPONSE_INVALID` / `JEV_PROVIDER_ERROR` | 记录分类，禁止返回上游原文 |
| 超时或连接中断 | 504 `JEV_TIMEOUT` / 502 `JEV_NETWORK_ERROR` | 结果与费用可能未知，禁止自动重放 |

- 用户断连或任务取消时传递 `AbortSignal`。低置信度属于成功结果。首版不接入用户扣费。
- [全局错误处理](../src/apps/base.ts)按 HTTP 503 推导 `retryable`。Jev 路由使用项目的 `failure()` 显式映射 JSON 格式错误、请求体超限和已知模型错误，对外返回 `retryable: false`，避免库外自动重放。其他错误仍交给原处理器。
- 在[指标白名单](../src/plugins/metrics.ts)加入 `typesafe` 和 `system_one`。日志保留 trace、模型版本、等待时间、尝试次数、窗口占用、耗时、用量和错误分类。禁止记录密钥、原始输入、题目、答案及上游错误正文。默认不缓存结果。

脚本使用 Redis 服务器时间。首次执行使用 EVAL，后续优先 EVALSHA，仅在 NOSCRIPT 时回退。限流元数据保留版本和冷却信息，运行期间不能手动清理。使用已有客户端检测到配额状态全部丢失时，至少暂停 122 秒并保留已知更长冷却，再允许单次探测。若协调数据与所有进程同时丢失，新进程无法区分首次启动，恢复流量前需等待原租约和冷却结束。部分键丢失导致计数不一致时拒绝发送，须检查 Redis 持久化和淘汰策略。

## 6. 验收范围

实际执行结果见[本地验收](acceptance/jev.md)。以下列出各层验收目标，真实模型质量需另行评估。

1. **库与适配器**。用本地 HTTP 替身验证正常混合题只发一次、响应乱序仍按键匹配、Score 小数、无效概率、缺题、超限、取消和超时。类型测试确认选项键可推导。验证超时零重放、429 和 529 全局冷却、遵守 Retry-After、至多一次重新申请额度后补发。
2. **进程内与内部 HTTP**。同一份样例从本地和 Fastify 注入调用，比较结果及错误。按[内部接口契约测试](../tests/contract/internal-services.test.ts)核对无公开路由、无公开 OpenAPI、禁止缓存。用隔离 PostgreSQL 与 Redis 验证撤销会话、并发限额和跨副本预算。无用户服务单独验收身份伪造、未授权服务和独立配额。
3. **多进程限流验收**。隔离真实 Redis，至少两个 API Server 和两个 Worker 同时请求本地上游替身。以发送记录验证任意滚动一秒内请求数与预留 token 总量、峰值并发和最小发送间隔。覆盖跨秒突发、大小请求混合、扩容、配额下调、超大单次请求、排队取消、进程退出、重复释放、连接断开和 Redis 故障。检查一个副本收到 429 后所有副本停止新放行，恢复时只出现一个探测请求。
4. **首个真实场景**。由场景负责人选择脱敏中文样本，比较候选版本的误判、漏判、低置信度占比、P95 延迟与输入用量，按业务风险决定是否自动执行。真实调用和费用需单独授权。替身测试只能证明契约和故障处理，不能证明模型质量或实际组织配额。

本次核对了当前工作树的内部注册链、身份策略和 HTTP 客户端。App 源码未发现 Jev 入口，未变更客户端契约。
