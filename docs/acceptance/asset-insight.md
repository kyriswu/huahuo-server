# 一次性深度洞察

2026-12-04，Server 开发基准为 `c85318b`。按本期约定，一份资产最多成功生成一次。P07 的独立状态和重试适用于洞察，成功后暂不标记待更新，不提供重新生成、版本选择或切换。已有手写正文也直接展示。清空曾成功生成的正文不会重置成功记录。

## 客户端调用

沿用资产接口的用户鉴权和错误信封。GET 不传幂等键。POST 使用 `X-Idempotency-Key`，请求重放用原键，新的用户操作使用新键。重放返回原操作快照，最新状态以 GET 为准。

| 操作 | 请求与结果 |
|---|---|
| 进入或恢复详情 | `GET /api/v1/content-assets/{contentAssetId}` 返回 `data.insightStatus` 和可选的 `data.insightTaskId`。状态为 `idle`、`processing`、`succeeded` 或 `failed`。始终展示 `data.parts` 中 `part == "germination"` 的当前正文。 |
| 点击洞察一下 | `POST /api/v1/content-assets/{contentAssetId}/insight` 无请求体或传 `{}`。不接受模板、用户正文或版本。新任务和进行中的任务返回 202，已有结果或需要处理的失败任务返回 200。响应为 `data.insightStatus` 和可选的 `data.taskId`。 |
| 等待和重试 | `GET /api/v1/tasks/{taskId}` 读取 `data.task.state`、`data.task.error` 和 `data.retryActions`。允许重试时通过 `POST /api/v1/tasks/{taskId}/retry` 提交 `{}`。任务完成后刷新资产详情及 ETag。已提交 AI 的任务不能取消。 |

- `401` 表示鉴权失败。资产不存在、已删除或跨用户提交返回 `404 CONTENT_ASSET_NOT_FOUND`。
- 正文未就绪、无可用文字或超出上限返回 `422 INSIGHT_SOURCE_INVALID`。不自动提取文件、识图、访问网址或截断正文。录音读取当前校对全文。来源上限为 50,000 个 UTF-16 码元。
- `AI_TEMPLATE_SOURCE_CHANGED` 或 `INSIGHT_TARGET_CHANGED` 表示生成期间内容变化。刷新详情，有正文直接展示，仍为空可用新键再次发起。版本冲突也可能在重试请求时返回 409。
- 下游拒绝、缺少配置等可重试失败使用原任务，最多执行 9 次。AI 输出为空、超限或包含图片标记等无效内容时不写入，用户可用新键重新发起。
- 超时、断连或调用中失去租约可能产生 `INSIGHT_OUTCOME_UNKNOWN`。不自动重发，也不创建替代任务。仅允许在输入未变化时显式重试原任务。若输入已变或超限，需人工核对下游执行记录。

## 服务端边界

- Worker 复用 `RECORDING_OUTLINE_SERVICE_URL`、`RECORDING_OUTLINE_SERVICE_TOKEN`，发送独立的提示词与原文，使用非流式响应和任务 ID 幂等键。首轮执行固定发布版本，重试校验请求摘要。Agent 必须支持按 ID 去重并返回原结果。未新增用户额度扣减。
- 管理后台维护唯一模板 `content_asset_insight / deep_insight`。默认生成最多三条观点、原文依据和创作角度。Markdown 上限为 10,000 个 UTF-16 码元。系统校验格式和长度，观点与引文的真实性仍需用户核对。
- `task_inputs` 保存来源与目标的修订标识。转写以 `transcriptionId` 和 `contentRevision` 为准。写回前在资产锁内核对用户、资产、来源和目标，缺失的目标行可首次创建。运行结果、当前正文、资产修订、同步事件和任务成功在同一事务提交。
- 洞察不改变纲要选择、有效标签或搜索索引。仅推进仍匹配旧资产修订的在途标签任务和待确认标签建议的适用修订，不新建标签任务。普通原文编辑仍使旧任务失效。
- 增量迁移 0017 新增一份模板及其首个发布版本，扩展场景和任务约束，按用户与资产限制进行中的任务和成功运行。无业务表新增、无物理外键、无资产回填。Scheduler 仅获运行标识、场景、状态的读取权限及失败处理所需列的更新权限。

## 验收与上线边界

- 只读核对 App `535fcb2`。资产详情页读取 `detail.germination`，按钮仍执行 1.8 秒本地计时器。本次未改 App，按钮尚未调用新接口。
- Node 26.11.0、pnpm 10.15.1 下类型检查、Lint 和构建通过。单元测试 1,280 项、契约测试 15 项通过。管理端构建有打包体积提示。
- 独立 PostgreSQL 17.9、Redis 7.4.8 集成测试通过 531 项，跳过 7 项文档解析、知识库及搜索的可选依赖测试。隔离库从 0015 应用 0016、0017 后重放无新增迁移。验证约束、索引、权限、业务外键数量为零及资产 CRUD。
- [洞察集成测试](../../tests/integration/asset-insight.test.ts) 的 10 个用例使用真实数据库角色、本地 HTTP Agent 替身和任务执行器。覆盖并发、跨用户、失败重试、租约失效、首次缺行、校对及编辑冲突、去重与标签并发。另运行了纲要、润色、录音和后台模板管理回归。
- [Apifox 资产详情](https://app.apifox.com/project/8965877/apis/api-539018659) 已更新并回读。已新增并回读[生成深度洞察](https://app.apifox.com/project/8965877/apis/api-544708973)、[查询任务](https://app.apifox.com/project/8965877/apis/api-544708995)和[重试任务](https://app.apifox.com/project/8965877/apis/api-544708998)。

## 测试环境发布清单

- [上次测试部署](https://github.com/kyriswu/huahuo-server/actions/runs/47260180003) 回执确认业务提交为 `5a17013`，与开发基准的源码树一致，已含 0016。本次清单仅追加 0017，复用四个角色的现有配置。约束验证和部分索引建立会扫描任务与运行表。目标行数未经测量，超过迁移锁或执行预算时停止，保留已提交迁移。
- 核对受保护的 [ACK 发布控制代码](https://github.com/kyriswu/huahuo-server/blob/4430de875078f3c863752ee498908d7981ee32c1/deploy/k8s/verify-candidate.py#L495)。依次升级 Worker、Scheduler、API 和 Admin，前一角色就绪且旧 Pod 退出后再更新下一角色。新 API 接流前不会投递洞察任务，现有任务格式和队列不变。任务兼容判断适用于此发布顺序。恢复时如需使用旧 Worker，应先停止新任务并处理在途洞察。
- 发布流程核对目标成功提交、迁移账本、权限和入口健康。生成依赖现有后台 Agent 配置。健康检查不验证模型可用性、输出质量或计费去重。
