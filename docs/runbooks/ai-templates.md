# AI 模板配置与 App 契约

Server 的 Admin 和 API 按各自的数据库账号使用同一个业务 PostgreSQL。
客户端可选模板覆盖 `content_asset_outline`（资产纲要）和 `editor_polish`（编辑器润色）。社会关系转变是编辑器润色的分组。
后台另有 `content_asset_insight`（深度洞察），固定使用 `deep_insight`。管理员可编辑提示词、启停和发布，系统变量为 `{{templateTitle}}` 和 `{{sourceTitle}}`。该场景提交时验证登录，受理后按任务归属异步执行，复用下文的 Agent 地址，不进入下文的客户端目录、通用运行和结果查询。见[洞察接口与验收](../acceptance/asset-insight.md)。
Admin 在「AI 模板配置」编辑展示内容、首屏数量、顺序、分组、启停和提示词。
草稿和发布版本有各自的版本号。每次发布或回滚在同一事务写入一个新版本和发布审计。
已开始的请求记录开始时读取的版本。模板项键可长期用于关联资产结果。

在提示词里输入或粘贴 `{{变量名}}` 后，Admin 自动标出变量。同一提示词内同名变量使用同色。
展开「变量用法与 API 传参」可查看匹配规则和请求示例。
资产纲要和编辑器润色的“场景设置”提供普通的命名常量配置，模板用 `{{常量名}}` 引用。点击“保存变量”后对后续调用生效，不保存为模板草稿，不参与发布或回滚。没有“场景设置”的页面不新增常量入口。
这两个场景均提供 `{{templateTitle}}` 和 `{{currentTime}}`，资产纲要另提供 `{{sourceTitle}}`。`currentTime` 由服务端自动取得，使用带 UTC 标识的 ISO 8601 格式，例如 `2026-12-08T07:30:00.000Z`；API 传参不能覆盖。
常量名称支持中文，最多 64 个字符，不能重复、包含空格或花括号、使用系统变量名。最多 50 条，每条内容最多 10,000 个 UTF-16 码元。常量内容可引用系统变量和其他常量；拒绝循环引用和超过 8 层的嵌套。
提示词与正文分别作为模型指令和用户文本传给 Agent。润色正文、修改位置、建议和理由可由后台发布的提示词定义，前端可按约定的分隔符解析同一次生成返回的文本。分隔符可能跨多个 SSE 片段。

## 发布与缓存

App 模板目录、润色生成和后台自动纲要共用读取服务。Redis 仅保存 `editor_polish` 和 `content_asset_outline` 两个场景的已发布模板。每个环境、每个服务发布版本最多两个键，格式为 `<queuePrefix>:<imageRevision>:published-template:v1:<scene>`，有效期 5 分钟。排查时可查看键的 TTL 和模板 revision，与后台展示的发布版本核对。Redis 读写失败或缓存格式异常会记录 `ai_template.cache_fallback`，每个实例每分钟至多一条，只记录场景与操作。

PostgreSQL 中的发布版本决定当前可用的内容。草稿保存沿用当前发布版本；发布或回滚会在事务提交时产生新版本，下一次读取便能识别。常量在实际生成时随数据库版本一起读取，单独保存即可生效。目录读取合并会话和版本校验，后台任务重试按原有规则读取已固定的版本与提示词。

ACK 使用 Git 归档构建，归档会将业务提交号写入缓存命名空间，新旧 API 和 Worker 各自读取对应发布版本的键，过期后由 Redis 回收。普通工作区启动时缺省取服务版本，可通过 `HUAHUO_IMAGE_REVISION` 环境变量明确指定。Redis 读取失败、数据损坏或版本不同均从数据库取值；事务内读取的结果在提交、释放连接后才写入缓存。用户输入和生成结果保存在各自的业务流程中。

## App

App 通过现有鉴权入口访问 Server，模板运行按登录账号校验会话、来源资产和结果归属。

| 方法和路径 | 请求与结果 |
| --- | --- |
| `GET /api/v1/ai-template-scenes/:sceneKey/items` | 场景为 `content_asset_outline` 或 `editor_polish`。省略 `parentKey` 读取顶层目录。点击 `kind: "group"` 项时传其 `itemKey` 作为 `parentKey`。返回已发布目录的 `revision`、`title`、首屏建议展示数 `displayLimit`、当前目录项数 `totalCount` 和按配置排序的 `items`。每项包含 `itemKey`、`kind`、`title`、`description`、`icon` 和 `childCount`。 |
| `POST /api/v1/ai-template-runs` | 传 `sceneKey`、`itemKey`、`input` 与 `X-Idempotency-Key`。可选的顶层 `variables` 为提示词提供变量值。纲要输入为 `{contentAssetId, sourceRevision}`。取资产详情 GET 的 `data.rawPartRevisionId` 作为 `sourceRevision`。润色输入为 `{text}`。 |
| `GET /api/v1/ai-template-runs/:runId` | 读取同一用户的运行状态或结果。进行中返回 202，成功返回 200，失败使用 Server 错误信封。 |
| `GET /api/v1/content-assets/:contentAssetId/ai-outline-results` | 返回当前原文版本下每个已生成模板的最新成功记录，用于「已整理」。记录含 `itemKey`、`runId`、`templateVersion` 和生成时间。 |
| `GET /api/v1/content-assets/:contentAssetId` | `data.parts` 仅含分栏标识和标题。图片资产省略 `outline` 分栏和 `data.outlineSelection`，其他类型的 `data.outlineSelection` 为当前选择或 `null`。原文版本取 `data.rawPartRevisionId`。保留 `data.etag`。 |
| `PUT /api/v1/content-assets/:contentAssetId/outline-selection` | JSON 请求体 `{"runId":"<UUID>"}`，请求头 `If-Match` 使用资产 ETag，`X-Idempotency-Key` 使用本次保存的键。200 返回资产写入响应，含新 `data.etag`、`data.outlineSelection` 和按键组织的 `data.parts.outline.contentMarkdown`。 |

### 纲要切换与恢复

1. 详情的 `data.parts` 中没有 `part == "outline"` 时，隐藏纲要 Tab 并跳过后续步骤。存在该项时，用 `title` 显示 Tab，从 `GET /api/v1/content-assets/{contentAssetId}/parts/outline` 读取 `data.status` 和 `data.contentMarkdown`。名称取自已采用结果所用的模板版本，缺少选择时显示「纲要」。`outlineSelection` 有值时包含 `runId`、`itemKey`、`templateVersion` 和 `sourceRevision`。当 `sourceRevision` 与当前 raw 的版本不同，保留该名称，可标记「基于旧版原文」。
2. 打开模板面板，按 `itemKey` 合并已发布目录和 `ai-outline-results`。先核对返回的 `sourceRevision` 与详情一致。用结果列表标记「已整理」，用详情的 `outlineSelection` 标记当前选择。同一模板的最新成功结果可能与当前采用的运行不同。已停用的模板仍可按运行 ID 切回已有结果，新生成要求模板可用。
3. 「切换」直接 PUT 目标结果的 `runId`。「整理 / 重新整理」先 POST 生成，成功后取 `data.runId` 再 PUT。生成成功的 `data` 含 `sceneKey`、`itemKey`、`templateVersion`、`state` 和 `result`。纲要结果为 `{contentAssetId, sourceRevision, outlineMarkdown}`，润色为 `{text}`。
4. PUT 成功后更新选择、正文和 ETag，或重新 GET 详情。写接口的 parts 是对象，详情 GET 的 parts 是数组。生成成功但保存超时，仅用原请求体、原 ETag 和原保存键重试 PUT。幂等回放返回当时保存的快照，有并发操作时再 GET 最新详情。
5. 新建自由创作首次保存文字或图片、直接上传的音频及携带已提取正文的合格资产会触发智能纲要。自由创作已有纲要时跳过首次生成。后台采用会更新资产版本，发起下一次保存时使用重新读取的 ETag。链接和录音卡的后台任务仅在原文版本匹配、纲要为空且入队后未改动时自动采用。纲要在生成期间被改过时保留成功记录和用户当前选择。任务完成后刷新资产详情及已整理列表。
6. 手动编辑纲要使用 `PATCH /api/v1/content-assets/{contentAssetId}`，请求体传 `{"parts":{"outline":"完整纲要"}}`。保留已采用的模板来源、名称和历史生成结果。重新采用模板将替换手动编辑过的纲要，操作前提示用户。仅修改 raw 时保留选择和纲要，旧结果退出新版原文的已整理列表。

| 状态与错误码 | App 处理 |
| --- | --- |
| 412 `CONTENT_ASSET_REVISION_MISMATCH` | 刷新详情，用户确认后用新 ETag 和新键重新选择。 |
| 409 `AI_TEMPLATE_SOURCE_CHANGED` | 刷新详情和已整理列表，按新原文重新整理。 |
| 409 `IDEMPOTENCY_CONFLICT` / `IDEMPOTENCY_KEY_EXPIRED` | 核对最新选择，新的保存操作用新键。 |
| 404 `AI_TEMPLATE_RUN_NOT_FOUND` / `CONTENT_ASSET_NOT_FOUND` | 目标运行不可采用或资产不可用，刷新列表或退出详情。 |
| 404 `AI_TEMPLATE_UNAVAILABLE` | 新生成时模板已停用，刷新目录。 |
| 400 `AI_TEMPLATE_SOURCE_INVALID`、`AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED`、`AI_TEMPLATE_IMAGE_TOO_LARGE`、`AI_TEMPLATE_IMAGE_LIMIT_EXCEEDED`、`AI_TEMPLATE_IMAGE_SOURCE_UNSUPPORTED` 或 `AI_TEMPLATE_IMAGE_NOT_FOUND` | 检查文章文字和原图。 |
| 503 `AI_TEMPLATE_IMAGE_PUBLIC_URL_UNAVAILABLE`、`AI_TEMPLATE_IMAGE_TIMEOUT` 或 `AI_TEMPLATE_IMAGE_UNAVAILABLE` | 图片准备失败，可以重新整理或按任务状态重试。 |

资产纲要、深度洞察的业务请求仍按资产 ID 和原文版本定位内容。服务端在提交时把正文中的 Resource ID 解析为带时限的公网签名原图地址，向 Agent 的 `/internal/v1/ai-template-runs` 发送有序的 `content`（文字和图片块），纯文字请求使用 `text`。内网 OSS endpoint 仅用于存储操作，签名沿用 `STORAGE_ALIYUN_OSS_PUBLIC_ENDPOINT`。Agent 继续返回 JSON 或 NDJSON。发布顺序为 Agent、Server API 和 Worker。

只读核对 App 提交 `535fcb2`。修改 `cd_content_asset_repository.dart` 的生成返回值以保留 runId，扩展详情解析并增加历史查询和选择请求。`cd_remote_asset_page.dart` 从服务端恢复选择，取消本页缓存和链接任务正文优先显示，保存期间避免重复切换。`cd_outline_template_sheet.dart` 依据服务端历史展示切换入口，并区分当前项与待选项。

### 提示词与响应格式

例如，提示词 `请用 {{语气}} 为 {{目标.读者}} 润色以下文字。` 可使用以下请求体。

```json
{
  "sceneKey": "editor_polish",
  "itemKey": "improve_opening",
  "input": { "text": "今天讨论了新方案。" },
  "variables": { "语气": "简洁", "目标.读者": "项目组" }
}
```

`variables` 的字段名可以自定义，值为字符串，也可传空字符串。Server 去掉占位符名称两端的空白，再与请求字段名逐字匹配，区分大小写。当前场景的系统变量优先于场景常量，场景常量优先于请求变量。没有对应值的占位符会移除，模板未引用的字段不参与生成。API 变量值里的双花括号只按字面插入一次。资产正文按原有图文顺序传给 Agent。

变量值最多 10,000 个 UTF-16 码元，生成请求体最多 400,000 字节，展开后的提示词最多 12,000 个 UTF-16 码元。若展开后没有实际指令，返回 `400 AI_TEMPLATE_PROMPT_INVALID`。
使用同一幂等键重试时，提交的变量键和值要一致，键顺序可以变动。省略 `variables` 等同于传空对象。

同一个生成接口的 OpenAPI 成功响应提供 `application/json` 和 `text/event-stream`。
App 每次调用通过 `Accept` 选择，所有模板都支持以下两种方式。

| App 请求头 | Server 返回 |
| --- | --- |
| 缺省或 `Accept: application/json` | 默认一次性返回 JSON |
| `Accept: text/event-stream` | SSE 流式返回。也可发送 `Accept: text/event-stream, application/json` |

SSE 的 `delta` 携带 `runId`、`text`，`result` 使用与 JSON 一致的成功信封。
进行中返回 202 JSON，开流前的失败使用 HTTP 错误信封，开流后的失败发终态
`error`。断线后可用已有 `runId` 或原幂等键查询。用原幂等键重取已完成的
结果时，可以重新选择返回格式。主动「重新整理」使用新幂等键。
当前 Flutter 纲要生成请求使用 JSON，轮询总期限为 95 秒。生成接口
允许最多 50,000 个输入字符、10,000 个输出字符，Server 执行期限为 90 秒。

## Server 调用 Agent

为 API 角色设置 `HUAHUO_AGENT_BASE_URL`，值为可从该进程访问的 Agent 私网 origin，
如内部 DNS 对应的 `http://agent:4111`。留空时生成接口返回
`503 AI_TEMPLATE_EXECUTOR_UNAVAILABLE`。App 目录和 Admin 配置仍通过业务库提供。

Server 从已发布模板生成 `{prompt, text, stream}`，通过
`POST /internal/v1/ai-template-runs` 及现有受信身份、Trace 头调用 Agent。
Agent 在单次模型调用中使用部署配置的模型，按需返回 JSON 或 NDJSON。
Server 将终态写入业务库，并为 App 转换 SSE 事件。内部接口的访问边界沿用
受信私网 origin。

## 验收

2026-12-04 在 Node 26.11.0 下通过类型检查、Lint、构建和 1,280 项单元测试。隔离 PostgreSQL / Redis 集成测试通过 520 项，跳过 7 项。模型与平台提取使用替身。迁移 0015 → 0016 和重复执行通过，业务外键为零，核对了结果查询索引和运行角色权限。手动切换、同文不同运行、旧原文、跨账号、自动采用、编辑后清空和旧录音任务分别由 AI 模板、资产和录音处理集成测试覆盖。

迁移先于新版 API 和 Worker 执行。新字段可空，历史资产保留原纲要，用户可从已整理列表主动选择。缺少入队时纲要版本的旧录音任务仅保存生成记录。交接时先排空旧 Worker，再切换 API，避免旧进程写纲要时遗漏选择信息。本次测试发布基准为 [ACK 成功回执](https://github.com/kyriswu/huahuo-server/actions/runs/47111533619) 对应的 b6f6fde。

`tests/integration/ai-templates.test.ts` 用真实隔离 PostgreSQL/Redis、API 和
Admin 各自的数据库账号，以及本机 Agent HTTP 替身验证配置发布、并发冲突、
回滚、目录子项、身份和 CSRF、两场景的变量匹配、幂等执行、JSON/SSE、账号归属、纲要应用与原文版本。
只读核对 App 提交 `fe6a02c`，`free_writing_page.dart` 和 `compose_inspiration_page.dart` 的 AI 润色按钮当前显示「AI 润色暂未接入」。本轮验收覆盖 Admin 与 Server HTTP 契约。

### 首次自动纲要的本地验收

迁移 `0024` 的列默认值为 false，仅新版创建入口显式启用。两种新增任务分别由 `content` 和 `ai` 队列消费。发布交接需要先完成迁移，排空并更新消费这两个队列的 Worker、更新 Scheduler，再开放新版资产创建入口。旧 Worker 无法识别新增任务类型。历史资产没有待回填作业。

测试基准为 `83b6e38`。受保护发布程序按 Worker、Scheduler、API、Admin 的顺序逐个更新，每个角色都要等旧 Pod 数为零且新版全部就绪后才继续。交接期间旧 API 创建的资产沿用列默认值，旧版排队任务仍由新版 Worker 按原类型处理。若新版 API 已经接流后需要回退，先停止新任务的产生，保留新版 Worker 和 Scheduler 处理已启用资产的待转写、待解析和待生成任务，再评估消费者回退。保留已应用的迁移。 [ACK 交接程序](https://github.com/kyriswu/huahuo-server/blob/4755371e77d183993d9ab73a605a3fc12d4a0026/deploy/k8s/verify-candidate.py#L454-L508)

本地使用隔离 PostgreSQL 和 Redis 从 `0023` 升级到 `0024`，重复执行没有待迁移项。集成测试 586 项通过，8 项按条件跳过，业务表外键数为零。覆盖草稿首次保存、音频回调重放、按版本读取文件原件、解析中编辑或移除原件、无文本文件、历史资产和手动纲要保护。文件和模型调用使用本地模拟服务，解析请求验证了文件字节及 `ocr_enabled=false`、`export_images=false`。 [笔记与纲要测试](../../tests/integration/recording-processing.test.ts) · [转写测试](../../tests/integration/content-asset-asr.test.ts) · [文件解析测试](../../tests/integration/document-extraction.test.ts)

Worker 交接测试在同一临时 PostgreSQL 实例中使用独立数据库，使 Scheduler 只调度该用例创建的任务。测试使用真实 Redis 队列，核对旧 Worker 排空后，交接前后的请求均由新 Worker 各执行一次。 [交接测试](../../tests/integration/release-drain.test.ts)

## 场景变量保存

`PUT /admin/api/v1/ai-template-scenes/:sceneKey/constants` 接受 `{constants:[{name,value}]}`，沿用管理员会话、CSRF 和操作审计。只接受资产纲要、编辑器润色。保存不改变 `draftRevision`、`publishedRevision` 或发布记录；模板保存与回滚也不改常量。错误配置返回 `400 AI_TEMPLATE_CONSTANTS_INVALID`。

后台纲要任务首次执行时保留编译后的提示词，任务重试保持相同常量内容和时间；不增加面向管理员的常量版本管理。旧运行记录的该字段可为空。0025 只追加场景常量与运行提示词字段，无历史数据回填。

若需回退到不支持常量的旧应用，先把已发布模板中的常量引用替换为完整提示词，再回退应用；保留已执行的迁移。
