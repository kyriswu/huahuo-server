# 基础定位 AI 模板接入核查报告

核查日期为 2026 年 12 月 15 日，范围为花火测试环境、Server 源码及本机 App 源码。

## 结论

**测试环境已接入并启用真实的基础定位 AI 模板 v3。最新任务已收到 Agent 输出，通过五段 Markdown 校验并保存报告。**

| 核查项 | 结果 | 证据 |
| --- | --- | --- |
| 测试模板 | `basic_positioning` 的当前发布版本为 v3。发布记录显示 2026-12-15 17:41:05（北京时间）。「启用生成」已开启，提示词有完整内容，页面无待发布差异。 | [测试后台 AI 模板配置](https://test-api.hzkeyouxiang.cn/admin#ai-templates) |
| 测试部署 | 提交 `cfcb815` 的测试发布成功，更新了 Worker 和 API，发布后测试 API 检查通过。 | [测试发布回执](https://github.com/kyriswu/huahuo-server/actions/runs/49502966712) |
| Server 报告链路 | 接收整卷问答并锁定模板版本。Worker 调用 Agent，校验报告结构，将原文和结构化结果写入账号的数字孪生。报告可通过账号接口查询。 | [提交服务](../../src/modules/basic-positioning/service.ts#L74) · [Worker](../../src/modules/basic-positioning/jobs.ts#L49) · [报告接口](basic-positioning.md#查询和重试) |
| App | 本机 `main@535fcb2` 的 `lib` 中未找到基础定位 API 调用或报告字段解析。App 真机展示待验。 | [App 源码核对记录](../app-reference.md#基础定位2026-12-11) |
| 最近一次真实运行 | 测试环境最新任务绑定 v3。北京时间 17:43:28 开始，17:43:41 完成，Worker 日志为 `task.step.finished`、`recorded`，任务状态为 `succeeded`。同一任务是当前生效报告的来源，Markdown 长度为 693 字符。生产环境本次未核查。 | 测试 Worker 日志和任务记录，任务 ID `e259a42a-3edb-49bb-9f1d-6fc99e1d539e` |

## 报告如何生成和读取

1. `POST /api/v1/me/basic-positioning/analyses` 接收完整问卷，返回 `202` 和 `taskId`。API 只使用已发布、已启用且提示词非空的模板，当次分析记录模板版本。模板停用或提示词为空时返回 `503 POSITIONING_TEMPLATE_UNAVAILABLE`。 [提交服务](../../src/modules/basic-positioning/service.ts#L74)
2. Worker 读取任务锁定的提示词，把 4 道或 7 道问答作为 JSON 文本，通过 Agent 执行一次非流式生成。只有最新一份提交生成成功才会更新当前报告。 [Worker](../../src/modules/basic-positioning/jobs.ts#L26) · [Agent 客户端](../../src/modules/ai-templates/agent-client.ts#L55)
3. `GET /api/v1/me/basic-positioning` 从 `data.report.markdown` 返回完整 Markdown 原文，同时返回 `facts` 和 `recommendations`。`facts` 直接取自答卷。v3 在报告正文中整理基础资料，整理后的措辞随 Markdown 原文返回。 [报告解析](../../src/modules/basic-positioning/markdown-report.ts#L35) · [报告响应示例](https://app.apifox.com/project/8965877/apis/api-547439355)

报告按顺序输出五节，每节都要有正文。缺段、错序或空段时，任务以 `POSITIONING_RESULT_INVALID` 失败，已有报告继续可查。 [报告校验](../../src/modules/basic-positioning/markdown-report.ts#L7) · [失败保留旧报告用例](../../tests/integration/basic-positioning.test.ts#L293)

1. 基础定位报告
2. 你的内容适合谁听
3. 你可以持续讲什么
4. 建议从哪里讲起
5. 还想问你一句

## 验证结果

- 本次在 Node 26.11.0 下复跑基础定位专项单测，10 项通过。 [专项单测](../../tests/unit/basic-positioning.test.ts)
- 测试发布对应的 PostgreSQL 和 Redis 集成检查通过。定位集成用例使用本地 HTTP Agent 替身，覆盖模板版本锁定、原文保存、跨会话读取和失败后保留旧报告。 [测试 CI](https://github.com/kyriswu/huahuo-server/actions/runs/49501913119) · [定位集成用例](../../tests/integration/basic-positioning.test.ts#L250)
- 本次只读检查了测试后台、Worker 日志和任务记录，沿用已有真实运行确认 v3 的结果。后续待验项为 App 真机取得并展示该报告。
