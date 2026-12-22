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

报告含 `markdown`、`analysisId`、`resultSchemaVersion`、`facts` 和 `recommendations`。仅最新提交成功时切换生效报告。新任务执行中或失败时保留上次生效资料。业务可调用 `BasicPositioning.readProfile(scope, r => r.facts)` 读取资料和版本。无报告时返回 null。

### Markdown 报告

展示 `data.report.markdown`。该字段保留 Agent 返回的完整 Markdown 字符串，包括首尾空白和换行。请按不可信文本渲染，禁用原始 HTML、危险链接和外部资源自动加载。有报告时必返原文。报告结构版本 `resultSchemaVersion` 仍为 `v1`，与题库和提示词版本独立。

Worker 使用提交时冻结的提示词，按题库顺序把问答快照作为 JSON 文本传给 Agent。一次调用生成整份报告，原文和结构化字段保存在同一行数字孪生资料中。按模板 v4，报告直接从 `## 你的基础资料` 开始，依次包含四个二级标题「你的基础资料」「建议的目标受众」「可以持续讲什么」「第一条，可以这样讲」，每节都需要正文，不加总标题、导语或其他栏目。缺段、错序、空段等错误触发 `POSITIONING_RESULT_INVALID`，不会覆盖旧报告。已保存的历史报告直接读取，不按新格式重新解析。

| 字段 | Markdown 报告的取值 |
| --- | --- |
| `facts` | 根据稳定题号映射已提交的答案，保留对应的答案编号。期望服务的客户进入 `intendedAudiences`。行业和已服务人群没有直接问题，分别保留 `null` 和空数组。 |
| `recommendations.targetAudiences`、`contentDirections` | 提取对应章节的段落或列表项。模板未提供逐句引用，建议的 `sourceAnswerIds` 表示本次整份答卷的来源范围。 |
| `recommendations.firstTopic` | 选题章节第一行进入 `title`，后续开场进入 `angle`。标题中的中英文冒号原样保留。只有标题时保留原文，结构化字段为 `null`。 |

[报告查询示例](https://app.apifox.com/project/8965877/apis/api-547439355)展示 Markdown 和结构化字段。修改固定标题前需要同步调整服务端解析和验收用例。

## 数字孪生存储

版本为 0 或没有记录时返回空报告。App 与 `readProfile` 共用查询，`latestTask` 独立按提交序号读取。提交和发布使用同一把账号锁，失败重试检查任务资格、调用状态和完成时间。

API 和业务只读当前用户的数字孪生。Worker 仅将最新提交的成功报告写入数字孪生，乱序完成的任务只更新完成时间。新生成的报告必须包含上述四段 Markdown，纯 JSON 输出会触发 POSITIONING_RESULT_INVALID。问卷、任务、提示词版本和结果结构版本随分析记录保留。

## 迁移及验收

0034 保留旧题库和已提交分析，迁移生效标记。0035 对同批创建的草稿表加锁，确认表为空且没有依赖后删除。发现记录时停止迁移，保留数据。App 不再调用单题保存或稍后填写。原工作区引导接口不变。

[单元测试](../../tests/unit/basic-positioning.test.ts)验证整卷校验、报告解析及异常输入。[隔离集成测试](../../tests/integration/basic-positioning.test.ts)用 PostgreSQL、Redis、BullMQ 和本地 HTTP 替身核对 11 题原文、提交、重试、跨会话读取及报告生效。

[0048](../../migrations/0048_basic_positioning_twin.sql) 迁入当前报告。[0049](../../migrations/0049_positioning_runtime_columns.sql) 收窄共用账号的整表 INSERT 授权，临时 PostgreSQL 17 复现旧授权冲突后连续两次同步通过。测试环境 3bdc104 完成四个服务更新，5 份当前报告均有原文和来源。
[0050](../../migrations/0050_basic_positioning_cutover.sql) 核对交接期间新增的报告，解除完成时间和结果副本的绑定。

[0051](../../migrations/0051_basic_positioning_remove_old_results.sql) 删除分析表的 result 和 is_active、旧正文、依赖约束和唯一索引。删除前核对当前报告来源和版本，缺失或不一致会回滚。校验生效报告必须有 Markdown。回退下限为 630c8ce。

[迁移测试](../../tests/integration/migration-upgrade.test.ts)验证最后一次写入、内容一致性和回滚。[业务测试](../../tests/integration/basic-positioning.test.ts)使用临时 PostgreSQL、Redis 和模拟 Agent，覆盖跨会话、失败重试、乱序和覆盖。同级 App 535fcb2 未检出基础定位接口调用。

## 2026-12-21 模板 v4 修复验收

原解析器要求旧版总标题和章节，已发布模板 v4 的四段输出因此报 `POSITIONING_RESULT_INVALID`。本次改为校验上述四个二级标题、顺序和非空正文；首条选题按首个换行拆为标题和开场，保留标题内的冒号。报告字段及 `resultSchemaVersion: v1` 不变。

[PR #416](https://github.com/kyriswu/huahuo-server/pull/416) 已合并为 `cbef1304ae3fb47b96a2acc24ecc3b424d6dc65b`。[测试发布 50792924118](https://github.com/kyriswu/huahuo-server/actions/runs/50792924118) 的集群回执和公网验收均成功，仅滚动 Worker、Admin；目标镜像为 `sha256:4af184214b97e6a7d13f2013a4b607c662c2413a054e7a477337224bc9b6c42c`。无迁移、配置或依赖变化。本记录依据发布终态回执，不补造各阶段过程证据。

- 本地替身：类型检查、相关 Lint、完整构建、11 项基础定位单元测试及候选全量 1,889 项单元/契约测试通过。
- 隔离真实依赖：候选 6 项基础定位集成测试使用临时 PostgreSQL、Redis 和 BullMQ，通过；Agent 为本地 HTTP 替身。未清空开发库。候选 CodeGraph CLI 不可用，调用链以当前源码复查；开发工作树已用 CodeGraph 核对入口和解析调用方。
- 真实测试环境：北京时间 2026-12-21 19:48:49，使用用户明确授权的测试账号，对原 `POSITIONING_RESULT_INVALID` 任务执行一次 runtime 重试，沿用冻结的 v4 模板和原始答卷。第 2 次执行变为 `succeeded`，`GET /api/v1/me/basic-positioning` 返回 HTTP 200，新报告成为生效报告。
- 实际返回校验：完整原文 462 字符，四个标题顺序正确；1 条目标受众、3 条内容方向、首条选题 `title` 和 `angle` 均有值。实际响应通过公开结果 Schema 校验，再次 GET 的报告内容一致。原始 JSON 和 Markdown 仅保存在本机 `.local/positioning-v4-live-response.json`、`.local/positioning-v4-live-report.md`，不提交账号信息或报告正文。
- 文档：[Apifox 既有查询接口](https://app.apifox.com/project/8965877/apis/api-547439355) 已同步 v4 说明、字段说明和响应示例，并回读核对；没有新增接口。

### 截图字段对应与未验边界

| 截图区域 | 当前接口字段 |
| --- | --- |
| 基础资料 | `data.report.facts`；完整生成文本在 `data.report.markdown` 第一节 |
| 目标受众 | `data.report.recommendations.targetAudiences[].value` |
| 可以持续讲什么 | `data.report.recommendations.contentDirections[].value`，本次真实返回 3 条 |
| 第一条，可以这样讲 | `data.report.recommendations.firstTopic.title`、`angle` |

同级 App `535fcb2` 只读核对未发现基础定位页面和接口调用，用户也说明最新页面可能尚未提交。截图可用于核对展示信息，不能证明 App 已正确读取上述字段或真机已渲染通过。截图中的「卡在哪」、方向短标题/补充说明及报价对比卡没有独立结构化字段；本次不从正文臆造这些值，也未修改 App。
