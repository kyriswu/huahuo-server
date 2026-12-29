# Jev 公共调用入口设计

2026-12-18 · 直接 HTTP 调用 · 验收见[本地记录](acceptance/jev.md)

**把 Jev 封装为一个支持多问题的 `jev.evaluate()`。** Server 和 Worker 在进程内调用。Agent 及其他受信服务通过 API Server 的内部 HTTP 接口调用同一实现。新增一个判断场景时，调用方只需定义问题和处理结果，无需新增 Server 路由、获取 TypeSafe 密钥或依赖本仓库代码。

## 1. 调用链与职责

```text
Server 业务模块 ─────────────────────────┐
Agent / 其他服务 → 内部路由 → 身份与授权 ─┤
                                        ├→ jev.evaluate → TypeSafe 或 JevModel
Worker 任务 → 任务归属与执行权校验 ───────┘
```

各进程共用代码，各自装配实例。API Server 和 Worker 持有上游凭据，直接发送 HTTP 请求。后台任务沿用 Worker 并发和 Scheduler 调度，Server 及 Agent 同步调用由所属调用方决定后续动作。

| 实现位置 | 责任 |
| --- | --- |
| `src/lib/jev/index.ts`、`contracts.ts` | 导出 `createJevClient`、问题和答案类型、校验规则与错误类型。一次调用最多发送一个 HTTP 请求，按原问题校验答案 |
| `src/integrations/jev/client.ts` | 按部署选定的 provider 选择固定端点及对应的 Bearer 密钥。通过现有 [ServiceHttpClient](../src/integrations/http-client.ts) 发请求 |
| `src/modules/jev/service.ts` | 向业务注入 `jev`，即 `JevService` 实例。其 `evaluate(context, input, options)` 负责业务授权，再调用库的 `client.evaluate(input, options)`，记录用量并映射错误 |
| `src/modules/jev/internal-routes.ts` | 将可信身份和请求体交给 Service，返回项目标准响应。经 [registerInternalRoutes](../src/http/internal-routes.ts) 注册 |
| [API Server](../src/apps/api-server.ts)、[Worker](../src/entrypoints/worker.ts) | 注入配置、适配器和 Service。单测注入替身 |

**哪些问题值得问、多少概率才执行、失败后如何处理，归调用方决定。** 例如 Agent 可将意图判断放在自己的代码里，低置信度时继续追问。多个调用方需要完全相同的判断时，再将问题定义及版本收回所属业务模块。公共库不读取资产、不执行工具、不写业务结果，也不自动切换到其他模型。

## 2. 一次调用能做什么

[服务工厂](../src/modules/jev/service.ts)在 API Server 与 Worker 各装配一次。API 业务传入已认证的 `Scope`，调用 `jev.evaluate(scope, input, { signal })`。Worker 调用 `jev.evaluateTask(attempt, input, { signal })`，通过现有任务事务校验租约、用户及工作区，释放事务后直接调用上游。两者都可传入更短的 `timeoutMs`，授权和 HTTP 响应读取共用该时限。任务提交时仍由所属业务负责版本及租约校验。现有业务未自动切换模型。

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
| `noul` | 一条是非判断，可附带 `criteria: { true: "…", false: "…" }` | `noul` 表示“是”的概率，无单独的 `confidence` |
| `choice` | 候选键与描述组成的对象 | `choice`、各候选的 `probabilities`、`confidence` |
| `score` | 从低到高排列的等级描述数组 | `score` 是从 0 开始的等级期望值，可为小数。保留 `legend` 和 `confidence`，以及上游提供的 `probabilities` |

[置信度](https://docs.typesafe.ai/confidence)反映分布的集中程度。库不把它当作正确率，也不设置跨场景统一阈值。若 B 依赖 A 的答案，由调用方先取 A，再决定是否发起 B。同一请求内的问题相互独立。首版关闭需要额外启用的图片、`box` 与长上下文功能，详见[模型能力与版本](https://docs.typesafe.ai/models)。

### 类型与运行时校验

- `evaluate<const Q extends Questions>(context, input, options)` 返回 `Promise<JevResult<Q>>`。答案映射为 `{ [K in keyof Q]: AnswerFor<Q[K]> }`，其中 Choice 的候选键从 `criteria` 推导。HTTP 与本地调用共用 TypeBox Schema 和语义校验，避免进程内调用绕过约束。
- 首版 `state` 接受字符串、JSON 对象或数组。问题名使用短标识符，排除原型相关键。每题必填非空文本 `instructions`。Choice 要求 2–255 个具名文本选项，Score 要求 2–10 个文本等级。禁止未知控制字段，拒绝非有限数字、循环引用、超深或超大输入。当前本地限制为每次 1–32 题、内部请求和包含模型名的上游请求各 256 KiB、响应 1 MiB、嵌套深度 16。进程内按数据属性复制快照，拒绝代理、可枚举访问器和稀疏数组。这些是花火侧预算，字节限制不能替代模型的 token 限制。
- JevModel 端点每次最多 8 题、Choice 最多 20 个选项。客户端提供 `maxQuestions`，超过选定 provider 的题量上限时返回 `JEV_INPUT_INVALID`。知识图谱 Worker 按每个候选 3 题组成批次，JevModel 每批最多 2 个候选，最后沿用全局排序逻辑。
- 校验答案键集合、题型、候选或等级集合、分数范围、概率及置信度范围、概率和的浮点误差、模型版本与非负安全整数用量，输入输出 Token 合计也须为安全整数。缺题、错题、未知候选或非法数值整次失败，禁止补默认答案。只投影已声明的返回字段。
- JevModel 文档示例中的 score 可只有分值和置信度。等级标签来自输入 criteria，缺失的概率分布保持省略；TypeSafe 仍校验完整等级标签与概率分布。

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

## 4. 调度与重试

Jev Lib 每次调用最多发送一次上游 HTTP 请求。数据库授权在发送之前完成。库内无令牌预算、Redis 协调、许可租约、排队或重试。上游适配器仍仅供库内部调用。

后台任务由 [Worker](../src/modules/tasks/queue.ts) 按任务队列的并发配置执行。任务执行失败时，[TaskEngine](../src/modules/tasks/engine.ts) 决定是否安排重试。明确限流或过载时，Jev 错误标记为 `retryable: true`，并携带上游提供的 `retryAfterMs`（如果有效）。Worker 将该提示交给现有任务重试逻辑，以常规退避和有效等待提示中的较长时间作为下一次可执行时间。[Scheduler](../src/modules/tasks/scheduler.ts) 按已有 outbox 调度。该等待发生在任务系统，调用 Jev 的进程无需保持一个等待中的模型请求。

同步调用方（Server、Agent、受信服务）收到限流或过载错误后自行决定重试、降级或结束。可使用有效的 `Retry-After`，否则按所属业务的重试策略处理。取消、超时或断连时，外部执行结果可能未知，这些错误标记为 `retryable: false`，由调用方按业务语义处理。

## 5. 上游调用和失败语义

使用 `JEV_PROVIDER` 选择 [TypeSafe System One](https://docs.typesafe.ai/api/system-one) 的 `POST https://coze-js-api.devtool.uk/typesafe/v1/systemone` 或 [JevModel](https://jevmodel.org/docs/) 的 `POST https://jevmodel.org/v1/systemone`，均发送 `{ model, state, questions }`。沿用项目现有 [ServiceHttpClient](../src/integrations/http-client.ts) 的超时、取消、禁止重定向、响应大小限制和追踪。

| 部署配置 | 含义 |
| --- | --- |
| `JEV_PROVIDER` | `typesafe` 或 `jevmodel`。未指定时优先使用已配置的 TypeSafe 密钥，只有 JevModel 密钥时自动选用 JevModel |
| `TYPESAFE_API_KEY` | TypeSafe 单个密钥 |
| `HTTPS_PROXY`、`NO_PROXY`、`NODE_USE_ENV_PROXY` | API 和 Worker 的通用出网配置，TypeSafe 和 JevModel 使用同一出口。 |
| `JEVMODEL_API_KEY` | JevModel 单个密钥 |
| `JEVMODEL_API_KEYS` | 逗号分隔的 JevModel 密钥列表，优先于单密钥配置 |
| `JEVMODEL_MODEL` | JevModel 独立固定模型版本，测试环境使用 `jev-1.14.0`；留空时沿用 `JEV_MODEL` |
| `JEV_MODEL` | TypeSafe 的固定模型版本及兼容的通用默认值 |
| `JEV_TIMEOUT_MS` | 总时限，默认 10,000 ms |

[环境模板](../.env.example)与 [Compose](../compose.yaml) 仅向 API Server 和 Worker 提供这些配置。选定 provider 的密钥留空时停用。JevModel 每个客户端按请求顺序轮询自己的密钥列表，不在同一次调用中切换 Key 重试。按该平台每 Key 每分钟 120 次的限制，三个 Key 合计每分钟 360 次（持续平均 6 次/秒），瞬时并发由上游实际剩余额度决定。Worker 负责任务层并发流控，Jev Lib 只将上游反馈交还调用方。已有 TypeSafe 单密钥配置可继续使用。

| 情况 | 内部 HTTP 与错误码 | `retryable` |
| --- | --- | --- |
| 身份无效或无权限 | 401 / 403，沿用项目身份错误 | false |
| 参数非法、超出上下文或请求体过大 | 400 `JEV_INPUT_INVALID` / 413 `JEV_INPUT_TOO_LARGE` | false |
| 上游限流（429）或过载（529） | 429 `JEV_RATE_LIMITED` / 503 `JEV_OVERLOADED` | true |
| 配置缺失、上游凭据失效 | 503 `JEV_NOT_CONFIGURED` / `JEV_PROVIDER_AUTH_FAILED` | false |
| JevModel 余额或模型访问限制（402） | 503 `JEV_PROVIDER_PAYMENT_REQUIRED` | false |
| JevModel 明确上游失败（502） | 502 `JEV_UPSTREAM_UNAVAILABLE` | true |
| 响应不合法、未识别协议错误 | 502 `JEV_RESPONSE_INVALID` / `JEV_PROVIDER_ERROR` | false |
| 取消、超时或连接中断 | 499 `JEV_CANCELLED` / 504 `JEV_TIMEOUT` / 502 `JEV_NETWORK_ERROR` | false |

进程内调用读取 `JevError.code`、`statusCode`、`retryable` 和可选的 `retryAfterMs`。两个内部 HTTP 入口继续使用原有响应 Envelope，限流和过载错误的 `error.retryable` 为 true。上游提供有效的 Retry-After 时，内部 HTTP 响应附带 `Retry-After` 秒数（向上取整），供调用方自行调度。

日志记录 trace、provider、模型版本、尝试次数（0 或 1）、耗时、实际用量、错误码及上游等待提示。密钥、原始输入、答案和上游错误正文不进入日志。指标按 `typesafe` 或 `jevmodel` 统计 `system_one` 操作。

## 6. 验收范围

实际执行结果见[本地验收](acceptance/jev.md)。

- 库使用本地 HTTP 替身验证直接并发发送、单次调用、多题类型、参数及结果校验、授权、取消、超时、上游拒绝与等待提示。
- 内部路由核对会话鉴权、服务身份验证、返回结构及 HTTP Retry-After；Worker 验证任务租约和取消。任务重试测试核对持久化的下一次可执行时间。
- 隔离的 Redis 仅服务现有后端依赖，Jev 调用不会创建协调键。真实模型质量与实际账号配额仍需真实业务使用后观察。
