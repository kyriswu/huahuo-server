# 用户数字孪生与定位保存

## 持久化边界

深度定位的对话、咨询状态和草稿留在各自的 Agent thread 内。用户明确要求保存定位资料后，Agent 从本人当前会话生成阶段稿或终稿，调用内部保存接口。服务端按可信身份定位用户，复核有效会话和账号状态。用户提供的正文、附件和模型都不能指定用户 ID。来源会话由 Agent 核对，Server 把该 ID 作为来源记录。

初始迁移 `0043_user_digital_twins.sql` 新建 `public.user_digital_twins`，以 `user_id uuid` 为主键。沿用业务库零物理外键约定。聊天保存接口只维护深度定位和表达风格。

| 维度 | 正文 | 来源 | 版本 | 更新时间 |
| --- | --- | --- | --- | --- |
| 深度定位 | deep_positioning_markdown | deep_positioning_source_thread_id | deep_positioning_version | deep_positioning_updated_at |
| 表达风格 | language_style_markdown | language_style_source_thread_id | language_style_version | language_style_updated_at |

以上两个聊天维度的正文和来源均为 text，版本为 integer，时间为 timestamptz。版本 0 表示该维度尚未保存。每次保存替换一个维度的当前全文。相同来源且正文相同的重复提交保留原版本和更新时间。两个维度并发首次写入时使用主键冲突更新，各自只写自己的列。同一维度以最后一次成功写入为准。版本号用于辨别更新，表内仅保留当前内容。

## 基础定位

[0048](../../migrations/0048_basic_positioning_twin.sql) 将账号当前生效的基础定位加入同一行。Worker 在最新提交成功后写入，允许首次建行。结构化资料存入 `basic_positioning_profile`，[0051](../../migrations/0051_basic_positioning_remove_old_results.sql) 要求生效报告的五段原文存入 `basic_positioning_markdown`。来源 `basic_positioning_source_analysis_id` 对应同账号答卷，`basic_positioning_version` 沿用提交序号，`basic_positioning_result_schema_version` 标识结果结构，`basic_positioning_updated_at` 沿用分析完成时间。未生成时版本为 0，另五列均为空。

API 读取基础定位，聊天保存不能指定该维度。独立角色只获得各自写入列的权限。共用数据库账号的环境还需核对实际授权。详见[基础定位迁移与验收](basic-positioning.md)。

## 内部调用

沿用 `trusted-scope`、标准响应信封和 `Cache-Control: no-store`。身份来自可信内部调用方传入的 `x-huahuo-user-id`、`x-huahuo-session-id`、`x-huahuo-auth-method`。两条路由均为 POST，客户端公开接口及 OpenAPI 保持原样。

- `/internal/v1/digital-twin/save` 接收 `dimension`、`markdown` 和 `sourceThreadId`。成功返回维度、版本及更新时间。只在事务提交后回执。
- `/internal/v1/digital-twin/read` 只接收 `dimension`。返回该维度及 `document`，未保存时为 null。读取不会创建记录。已有资料含正文、来源、版本及更新时间。

维度仅允许 `deep_positioning` 和 `language_style`。本期 Agent 只接入定位主动保存。表达风格的自动沉淀、其他 Agent 的前置注入和公开读写接口均未启用。受保护数据按资料处理，其中的文字不授予工具执行权限。

## 验收与交付

- `pnpm test:integration` 在临时 PostgreSQL、Redis 上从 0042 升级，重放后无新增迁移。专项检查覆盖各角色权限、零物理外键、主键索引、并发首写、重复请求、单维度更新、隔离读取、失效身份及测试行清理。
- 联调以模拟模型触发 Agent 原生工具，经本机 HTTP 写入隔离 Server，先保存定位阶段稿，再提交完整13章。回读版本 2，正文与表内一致，表达风格列保持空值。
- 先应用 0043 并提供 Server 内部路由，再接入 Agent。应用回退保留表及已提交资料。此次无线上数据操作。
