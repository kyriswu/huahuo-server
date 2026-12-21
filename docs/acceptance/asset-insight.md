# 一次性深度洞察

2026-12-04，Server 开发基准为 `c85318b`。按本期约定，一份资产最多成功生成一次。P07 的独立状态和重试适用于洞察，成功后暂不标记待更新，不提供重新生成、版本选择或切换。已有手写正文也直接展示。清空曾成功生成的正文不会重置成功记录。

## 客户端调用

沿用资产接口的用户鉴权和错误信封。GET 不传幂等键。POST 使用 `X-Idempotency-Key`，请求重放用原键，新的用户操作使用新键。重放返回原操作快照，最新状态以 GET 为准。

| 操作 | 请求与结果 |
|---|---|
| 进入深度洞察分栏 | `GET /api/v1/content-assets/{contentAssetId}/parts/germination` 返回 `data.status`、`data.taskId`、`data.error` 和 `data.contentMarkdown`。`idle` 展示生成入口，`processing` 局部轮询，`ready` 展示已保存的正文，`failed` 展示错误。 |
| 点击洞察一下 | `POST /api/v1/content-assets/{contentAssetId}/insight` 无请求体或传 `{}`。不接受模板、用户正文或版本。新任务和进行中的任务返回 202，已有结果或需要处理的失败任务返回 200。响应为 `data.insightStatus` 和可选的 `data.taskId`。 |
| 等待和重试 | `GET /api/v1/tasks/{taskId}` 读取 `data.task.state`、`data.task.error` 和 `data.retryActions`。允许重试时通过 `POST /api/v1/tasks/{taskId}/retry` 提交 `{}`。任务完成后刷新洞察分栏及 ETag。已提交 AI 的任务不能取消。 |

- `401` 表示鉴权失败。资产不存在、已删除或跨用户提交返回 `404 CONTENT_ASSET_NOT_FOUND`。
- 正文未就绪、无可用文字或超出上限返回 `422 INSIGHT_SOURCE_INVALID`。不自动提取文件、识图、访问网址或截断正文。录音读取当前校对全文。来源上限为 50,000 个 UTF-16 码元。
- `AI_TEMPLATE_SOURCE_CHANGED` 或 `INSIGHT_TARGET_CHANGED` 表示来源、目标或重试时的模板版本发生变化。刷新洞察分栏，有正文直接展示，仍为空可用新键再次发起。版本冲突也可能在重试请求时返回 409。
- 下游拒绝、缺少配置等可重试失败使用原任务，最多执行 9 次。AI 输出为空、超限或包含图片标记等无效内容时不写入，用户可用新键重新发起。
- 超时、断连或调用中失去租约可能产生 `INSIGHT_OUTCOME_UNKNOWN`。失败满 90 秒后，资产就绪、洞察正文为空、无成功记录且未达到次数上限时，重新查询原任务可获得 `runtime.allowed=true`。用户在 App 重新进入资产详情后可点击「重试生成」。旧任务的 `retryable=false` 不需要批量更新。等待期间重试返回 `409 TASK_RETRY_NOT_ALLOWED`。生成接口始终复用原任务，由用户主动重试。
- 提交重试时如果原任务已经成功，接口返回 `200`、原任务 ID 和结果 ID。刷新洞察分栏即可读取结果。

## 服务端边界

- API 与手动纲要、润色共用 `HUAHUO_AGENT_BASE_URL` 和 `POST /internal/v1/ai-template-runs`。提交和显式重试时校验会话。发送前复核任务租约、账号、资产归属及来源版本，按内部协议携带受信用户与调用关联信息，独立传递提示词和正文，以任务 ID 为幂等键。调用时限 90 秒。任务输入不保存登录凭据。未新增用户额度扣减。
- 创建或重试任务时在同一事务内领取 150 秒租约，事务提交后异步调用。执行进度存入任务和事件，成功运行也是任务结果。关闭 API 时等待进行中的调用。API 意外退出时 Scheduler 处理到期租约，第一次执行中断且尚未登记模型请求时，交给 Worker 接手一次。已经登记发送意图且无法确定结果时停止自动重发。
- 允许重试的已知拒绝、未发送失败或等待期结束的结果未知任务由用户显式重试，沿用任务 ID、Agent 幂等键和当次请求的有效会话。已有运行须复核发布版本和请求摘要。等待期用于减少与上一次请求重叠，Agent 重复执行仍有可能，资产正文仅能成功生成并保存一次。旧版缺配置的任务没有运行记录，可直接重试。旧队列中的任务由 Worker 按任务归属执行，原会话状态不影响进度。见[任务与订阅规则](on-demand-app-events.md)。
- 管理后台维护唯一模板 `content_asset_insight / deep_insight`。默认生成最多三条观点、原文依据和创作角度。Markdown 上限为 10,000 个 UTF-16 码元。系统校验格式和长度，观点与引文的真实性仍需用户核对。
- `task_inputs` 保存来源与目标的修订标识。转写以 `transcriptionId` 和 `contentRevision` 为准。写回前在资产锁内核对用户、资产、来源和目标，缺失的目标行可首次创建。运行结果、当前正文、资产修订、同步事件和任务成功在同一事务提交。
- 洞察不改变纲要选择、有效标签或搜索索引。仅推进仍匹配旧资产修订的在途标签任务和待确认标签建议的适用修订，不新建标签任务。普通原文编辑仍使旧任务失效。
- 增量迁移 0017 新增一份模板及其首个发布版本，扩展场景和任务约束，按用户与资产限制进行中的任务和成功运行。无业务表新增、无物理外键、无资产回填。Scheduler 仅获运行标识、场景、状态的读取权限及失败处理所需列的更新权限。

## 0017 首次验收

- 只读核对 App `535fcb2`。资产详情页读取 `detail.germination`，按钮仍执行 1.8 秒本地计时器。本次未改 App，按钮尚未调用新接口。
- Node 26.11.0、pnpm 10.15.1 下类型检查、Lint 和构建通过。单元测试 1,280 项、契约测试 15 项通过。管理端构建有打包体积提示。
- 独立 PostgreSQL 17.9、Redis 7.4.8 集成测试通过 531 项，跳过 7 项文档解析、知识库及搜索的可选依赖测试。隔离库从 0015 应用 0016、0017 后重放无新增迁移。验证约束、索引、权限、业务外键数量为零及资产 CRUD。
- [洞察集成测试](../../tests/integration/asset-insight.test.ts) 的 10 个用例使用真实数据库角色、本地 HTTP Agent 替身和任务执行器。覆盖并发、跨用户、失败重试、租约失效、首次缺行、校对及编辑冲突、去重与标签并发。另运行了纲要、润色、录音和后台模板管理回归。
- [Apifox 资产详情](https://app.apifox.com/project/8965877/apis/api-539018659) 已更新并回读。已新增并回读[生成深度洞察](https://app.apifox.com/project/8965877/apis/api-544708973)、[查询任务](https://app.apifox.com/project/8965877/apis/api-544708995)和[重试任务](https://app.apifox.com/project/8965877/apis/api-544708998)。

## 0017 首次测试发布

- [上次测试部署](https://github.com/kyriswu/huahuo-server/actions/runs/47260180003) 回执确认业务提交为 `5a17013`，与开发基准的源码树一致，已含 0016。本次清单仅追加 0017，复用四个角色的现有配置。约束验证和部分索引建立会扫描任务与运行表。目标行数未经测量，超过迁移锁或执行预算时停止，保留已提交迁移。
- 核对受保护的 [ACK 发布控制代码](https://github.com/kyriswu/huahuo-server/blob/4430de875078f3c863752ee498908d7981ee32c1/deploy/k8s/verify-candidate.py#L495)。依次升级 Worker、Scheduler、API 和 Admin，前一角色就绪且旧 Pod 退出后再更新下一角色。新 API 接流前不会投递洞察任务，现有任务格式和队列不变。任务兼容判断适用于此发布顺序。恢复时如需使用旧 Worker，应先停止新任务并处理在途洞察。
- 发布流程核对目标成功提交、迁移账本、权限和入口健康。生成依赖现有后台 Agent 配置。健康检查不验证模型可用性、输出质量或计费去重。

## 历史版本的模板调用验收

测试环境上次[成功发布](https://github.com/kyriswu/huahuo-server/actions/runs/47282687088/attempts/2)为 `14b8205`，数据库版本 17。测试 API 已配置 Agent 私网地址。本次无需新增环境变量、权限、迁移或回填。依次更新 Worker、Scheduler、API、Admin。旧版 Worker 不会收到新 API 执行的洞察任务，旧任务的请求和结果仍可查询。

只读核对 App 远端 `40a5327` 通过任务接口轮询并按 `retryActions.allowed` 显示重试。客户端请求形态保持不变。Apifox 已更新生成、任务查询和重试规则。

本地使用隔离 PostgreSQL、Redis 和本地 HTTP Agent 验证真实登录校验和异步执行。13 个洞察用例覆盖当前会话、旧失败任务、明确拒绝、未知结果、失去租约、并发编辑和一次性保存。数据库从 0017 重放无待执行迁移。测试环境真实生成验收与这些替身测试分别记录。

## 2026-12-04 测试环境真实生成验收

提交 `e022a24` 通过 [CI](https://github.com/kyriswu/huahuo-server/actions/runs/47302952013) 并[部署到测试环境](https://github.com/kyriswu/huahuo-server/actions/runs/47303399398)。API 沿用现有 Agent 地址和当前用户登录态。数据库保持 0017。

- 测试账号正常登录后，新建一条使用虚构图书馆材料的资产，确认洞察为空、状态为 `idle`。
- 首次生成返回 HTTP 202，轮询任务从 `processing` 到 `succeeded`。请求追踪 ID 为 `a5daeebcf46401ba489a4136515b44ba`。
- 重新查询资产详情，读回 928 个字符的 Markdown 正文，重算 SHA-256 与服务端记录一致。
- 换用新的幂等键再次请求，返回 HTTP 200 和同一个已成功的任务 ID。验收后软删除临时资产并退出本次会话。

此次真实验收未重试用户原有的失败任务。旧任务重试由上述本地集成测试覆盖。


## 2026-12-14 结果未知任务恢复验收

- CodeGraph 核对了任务查询和重试路由，以及 API 洞察执行器、Worker 旧任务失败处理和 Scheduler 租约恢复的调用关系。再次核对查询与提交共用重试条件。
- 只读核对 App 本地提交 `535fcb2` 和远端 [任务解析实现](https://github.com/kyriswu/huahuo-ai/blob/main/lib/features/home/data/cd_content_asset_repository.dart#L822)。远端实现使用 `retryActions` 中的 `runtime.allowed` 控制按钮，并用同一任务 ID 读取重试状态。
- 隔离 PostgreSQL、Redis 和本地 HTTP Agent 替身的 85 项相关集成测试通过，其中 13 项洞察测试覆盖未知结果的等待期、旧失败任务、跨用户拒绝、并发点击、原文版本变化、用户填写正文及成功结果复用。回归覆盖现有 AI 模板、任务和聊天。Node 26.11.0 下类型检查、相关文件 Lint、1,626 项单元及契约测试通过。
- Apifox 已回读[生成](https://app.apifox.com/project/8965877/apis/api-544708973)、[任务查询](https://app.apifox.com/project/8965877/apis/api-544708995)和[重试](https://app.apifox.com/project/8965877/apis/api-544708998)。本次为本地验收，测试环境实际资产待发布后验证。
