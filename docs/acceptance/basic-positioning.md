# v0.3.0 基础定位联调说明

[飞书设计方案](https://r1mn4zjib7v.feishu.cn/docx/O0LRdeMSdoolV9xh3PLczbTknyf#doxcnKve0NG3zPmaim4vXGf7Acc) · [路由与响应](../../src/modules/basic-positioning/routes.ts) · [迁移 0033](../../migrations/0033_basic_positioning.sql)

## 问卷与分析

所有入口使用登录账号，路径前缀为 `/api/v1/me/basic-positioning`。写请求携带 `Idempotency-Key`，网络重放保持同一键和请求内容。请求体不传工作区 ID 或用户 ID。下表描述成功信封内的 `data`。

| 请求 | JSON 请求体 | 成功结果 |
| --- | --- | --- |
| GET 前缀本身 | 无 | 200，当前问卷、`latestTask` 和 `report` |
| PUT `/answers/{questionId}` | `{"expectedVersion":0,"answer":"我做室内设计"}` | 200，更新后的问卷 |
| POST `/defer` | `{"expectedVersion":1}` | 200，保留答案并返回新的版本和 `deferredAt` |
| POST `/analyses` | `{"expectedVersion":5}` | 202，返回 `taskId`，同一问卷版本重复提交复用任务 |

问卷包括 `questionnaireVersion`、`version`、`businessMode`、`answers`、`currentQuestion` 和 `deferredAt`。首次读取的版本为 0，首次写入绑定已发布题库。每次答题或暂缓都以服务端返回的最新 `version` 作为下次的 `expectedVersion`。提交分析不增加答题版本。旧版本写入返回 409，客户端应保留未提交文字并刷新进度。

当前题目返回 `id`、`text`、`required` 和 `maxLength`。v1 每题必答，每题上限暂定 2,000 个字符。服务端按文字规则判断首题 `business_intro` 是否明确表达了当前业务状况。无法判断时返回同一 ID 和追问文案，继续按该 ID 提交，历次问答分别编号。确认后进入有业务 4 题或无业务 7 题。改答首题后，确认分支改变时移除旧分支答案。允许改答已答题，不允许跳题或代填另一分支。完成后 `currentQuestion` 为 null。

- 非法题目或答案返回 400，答题不全时提交返回 409。未启用有效模板时提交返回 503，答案仍可读取。
- 从 `GET /api/v1/tasks/{taskId}` 读取任务状态。若 `retryActions` 允许，向 `POST /api/v1/tasks/{taskId}/retry` 提交 `{"stage":"runtime"}`，带新幂等键。重试更新调用会话，沿用分析时的问答快照和模板版本。
- 任务成功后刷新问卷。首次成功前 `report` 为 null。新任务排队、执行或失败时仍可读取之前生效的报告。旧任务晚完成只保存自己的结果。

## 数据消费与联调边界

报告含 `analysisId`、`resultSchemaVersion`、`facts`、`recommendations`。来源 `sourceAnswerIds` 关联该分析的冻结快照，编辑后的当前草稿可能已经不同。业务代码可调用 `BasicPositioning.readProfile(scope, r => r.facts)`，得到资料和结构版本及所选数据，无生效资料时返回 null。选题可单独选取用户现有服务对象、意向和 AI 建议。工作区创作设置由消费方叠加。

后台 AI 模板的「基础定位」场景初始停用。填入已有提示词、打开「启用生成」并发布后，新提交绑定发布版本。Worker 使用 `prompt` 传模板，使用 `text` 传整份 JSON 问答，`stream` 为 false。按[结构定义](../../src/modules/basic-positioning/result.ts)校验字段、类型及引用。无效结果可手动重试。网络中断等无法确定上游是否执行的情况标记为 `POSITIONING_OUTCOME_UNKNOWN`，避免自动重复请求。

[单元测试](../../tests/unit/basic-positioning.test.ts)验证分流、追问、改答和 JSON 校验。[隔离集成测试](../../tests/integration/basic-positioning.test.ts)使用 PostgreSQL、Redis、BullMQ、真实 Worker 与本地 HTTP 替身。真实 Agent 和 App 联调待完成。未新增题库编辑后台，未修改历史工作区问卷。
