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

### Markdown 报告

优先展示 `data.report.markdown`。该字段保留 Agent 返回的完整 Markdown 字符串，包括首尾空白和换行。请按不可信文本渲染，禁用原始 HTML、危险链接和外部资源自动加载。旧 JSON 报告不含该字段，继续使用结构化字段展示。报告结构版本 `resultSchemaVersion` 仍为 `v1`，与题库和提示词版本独立。

Worker 使用提交时冻结的提示词，按题库顺序把问答快照作为 JSON 文本传给 Agent。一次调用生成整份报告，原文和结构化字段保存在同一行数字孪生资料中。模板需依次输出一级标题「基础定位报告」及核心判断，再输出四个二级标题「你的内容适合谁听」「你可以持续讲什么」「建议从哪里讲起」「还想问你一句」。每节都需要正文。缺段、错序、空段等错误触发 `POSITIONING_RESULT_INVALID`，不会覆盖旧报告。

| 字段 | Markdown 报告的取值 |
| --- | --- |
| `facts` | 根据稳定题号映射已提交的答案，保留对应的答案编号。期望服务的客户进入 `intendedAudiences`。行业和已服务人群没有直接问题，分别保留 `null` 和空数组。 |
| `recommendations.targetAudiences`、`contentDirections` | 提取对应章节的段落或列表项。模板未提供逐句引用，建议的 `sourceAnswerIds` 表示本次整份答卷的来源范围。 |
| `recommendations.firstTopic` | 从选题章节按换行或冒号区分标题与切入角度。只有标题时保留原文，结构化字段为 `null`。 |

[报告查询示例](https://app.apifox.com/project/8965877/apis/api-547439355)同时展示 Markdown 和旧版 JSON。修改固定标题前需要同步调整服务端解析和验收用例。

## 当前报告与答卷

迁移 [0050](../../migrations/0050_basic_positioning_twin.sql) 后，当前报告仅存于 `user_digital_twins`。按账号读取本维度，版本为 0 或没有记录时返回空报告。纯 JSON 结果会清空原 Markdown，接口省略该字段。App 与 `readProfile` 共用查询，`latestTask` 仍独立按提交序号读取。

`basic_positioning_analyses` 保存答卷、模板与结果结构版本、任务关联和时间。Worker 在任务成功事务中记录 `completed_at`，与新提交共用账号锁。仅最新提交可替换孪生表的基础定位六列。旧任务晚完成时只更新完成时间和任务状态，任务框架保留摘要与字节数。失败任务的重试仍检查任务资格、调用状态和完成时间。历史报告正文不会保留，答案和模板版本不能保证精确复现旧报告。

## 迁移及验收

0034 保留旧题库和已提交分析，迁移生效标记。0035 对同批创建的草稿表加锁，确认表为空且没有依赖后删除。发现记录时停止迁移，保留数据。App 不再调用单题保存或稍后填写。原工作区引导接口不变。

[单元测试](../../tests/unit/basic-positioning.test.ts)验证整卷校验、报告解析及异常输入。[隔离集成测试](../../tests/integration/basic-positioning.test.ts)用 PostgreSQL、Redis、BullMQ 和本地 HTTP 替身核对 11 题原文、提交、重试、跨会话读取及报告生效。

0050 需要维护窗口。发布前统计生效及非生效报告数、数据量、异常归属及锁等待，确认历史正文处置和可恢复备份，暂停提交、排空任务并停止旧 API 与 Worker。只在数据规模和锁时长可控时执行。否则先评估独立分批迁移。旧列删除后旧服务不能继续运行。

同一迁移事务在锁内按旧 `is_active` 复制唯一生效报告，核对账号、来源、序号、结构版本、原文、结构化结果和完成时间。生效记录找不到未删除的账号、结构异常或内容不一致都会回滚。核对后移除 `result`、`is_active` 及其相关约束和索引，保留待执行任务与全部答卷。提交后需用兼容新结构的版本前向修复。

本轮只读核对同级 App `535fcb2` 的 `lib`，未找到基础定位接口调用。三个客户端接口与 AI 模板契约不变。本地集成测试使用真实临时数据库、队列和模拟 Agent，不代表真实 AI 或 App 联调。

### 2026-12-14 本地验收

- Node 26.11.0、pnpm 10.15.1。类型检查与改动文件 ESLint 通过。基础定位、迁移文件及发布清单单元测试共 105 项通过。
- `pnpm test:integration --ci-group=rest` 在独立 PostgreSQL 17、Redis 7 和本地 HTTP Agent 替身下通过 674 项，跳过 10 项。当时的迁移从 0045 升至 0048（合并 test 前编号），重放无待执行项。未运行独立的 FunASR 工作流组。
- [升级用例](../../tests/integration/migration-upgrade.test.ts)验证旧生效标记优先于较新但未生效的分析、纯 JSON、其他维度保留与异常数据回滚。角色测试核对 Worker 不能修改聊天维度或读取结构化报告，API 不能插入或更新基础定位资料。该证据仅覆盖本机分角色环境。
