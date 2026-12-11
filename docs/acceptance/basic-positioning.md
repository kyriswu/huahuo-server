# v0.3.0 基础定位联调说明

[题目列表完整响应 data](basic-positioning-questionnaire.json) · [路由](../../src/modules/basic-positioning/routes.ts) · [题库与迁移 0034](../../migrations/0034_basic_positioning_question_list.sql)

## App 调用顺序

登录后使用账号级接口，用户和工作区 ID 不放进请求体。开始或重新定位时，App 每次从第一题开始。用户点击「有业务」或「没业务」选择分支，服务端不根据自述判断。未提交的答案只保存在当前答题页面的内存中，退出或闪退后丢弃。重新填写不影响已有报告。

| 请求 | 成功结果 |
| --- | --- |
| GET `/api/v1/me/basic-positioning/questionnaire` | 200，返回 `questionnaireVersion` 和 `branches` |
| POST `/api/v1/me/basic-positioning/analyses` | 202，创建分析任务并返回 `taskId` |
| GET `/api/v1/me/basic-positioning` | 200，返回 `latestTask` 和 `report`，两者均可为 null |

### 题目列表

`branches.business` 为有业务 4 题，`branches.no_business` 为没业务 7 题。按返回顺序展示。每题含稳定的 `id`、大标题 `title`、小文字 `description`、输入框示例 `placeholder`、必答标记 `required` 和长度限制 `maxLength`。示例已含“例如：”，输入框留空时展示，不能作为用户答案提交。当前 v2 每题必答，最多 2,000 个字符。

```json
{
  "id": "customer_region",
  "title": "你的客户主要在哪里？",
  "description": "可以说说主要服务的城市或地区。",
  "placeholder": "例如：主要服务杭州，也接全国的线上客户。",
  "required": true,
  "maxLength": 2000
}
```

### 提交完整问卷

携带 `Idempotency-Key`。同一次提交的网络重试复用键和请求体，主动重新定位使用新键。请求示例为有业务分支。

```json
{
  "questionnaireVersion": "v2",
  "businessMode": "business",
  "answers": [
    { "questionId": "customer_region", "answer": "杭州" },
    { "questionId": "product_service", "answer": "室内设计和旧房改造" },
    { "questionId": "desired_customer", "answer": "准备翻新旧房的家庭" },
    { "questionId": "sustainable_topics", "answer": "开工准备和装修预算" }
  ]
}
```

只传所选分支的题目 ID 和答案。服务端按发布版本校验，依题库顺序补全标题和 `answerId`。第 3 题 `desired_customer` 表示想服务的客户，不能据此认定已服务过这些客户。输入框示例和辅助说明不进入 AI 问答快照。

- 400 表示必答缺失、题目重复、跨分支或答案非法。
- 409 表示题库版本不可用或幂等键冲突。旧分流题库 v1 不再接受新提交。
- 503 表示题库或模板暂不可用。模板停用时不会创建任务，App 可在当前页面保留输入。

### 查询和重试

提交后即使退出页面，任务也会继续。通过 `GET /api/v1/tasks/{taskId}` 读取任务状态。若 `retryActions` 允许，可带新幂等键向 `POST /api/v1/tasks/{taskId}/retry` 提交 `{"stage":"runtime"}`。重试更新调用会话，沿用冻结的问答和模板版本。上游执行结果不明时不重复请求。

报告含 `analysisId`、`resultSchemaVersion`、`facts` 和 `recommendations`。仅最新提交成功时切换生效报告。新任务执行中或失败时保留上次生效资料。业务可调用 `BasicPositioning.readProfile(scope, r => r.facts)` 读取资料和版本。无报告时返回 null。

## 迁移及验收

0034 保留旧题库和已提交分析，迁移生效标记，删除草稿表。已有 0033 实例升级前须确认旧定位接口和 Worker 不再读写，未提交草稿可丢弃。App 不再调用单题保存或稍后填写。原工作区引导接口不变。

[单元测试](../../tests/unit/basic-positioning.test.ts)验证整卷校验和结果结构。[隔离集成测试](../../tests/integration/basic-positioning.test.ts)用 PostgreSQL、Redis、BullMQ 和本地 HTTP 替身核对 11 题原文、提交、重试与报告生效。真实提示词需在后台配置并发布，真实 Agent 和 App 尚未联调。
