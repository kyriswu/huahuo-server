# 资产与搜索术语

**资产（ContentAsset）是用户创作或导入后可管理的内容。** 资产归用户持有，正文、录音或原文件可以通过对应关系挂在同一个资产上。后续分类、处理和使用方式围绕资产建立。

| 概念 | 当前 Server 表达 |
| --- | --- |
| 资产身份与归属 | PostgreSQL 的 `content_assets.content_asset_id` 和 `user_id`。API 使用 `contentAssetId` 和 `contentAssetRevisionId`。 |
| 正文 | `content_asset_parts` 保存各部分的当前内容。常用部分为 `raw`、`outline`、`germination`。正文部分的修订使用 `partRevisionId`。 |
| 文件与录音原件 | `Resource`，表为 `resources`，API 使用 `resourceId`。`content_asset_resource_refs` 建立资产与原文件的引用。 |
| 可见范围与整理 | 按登录账号读取资产。`content_assets.folder_id` 保存唯一的可空文件夹位置。文件夹软删后，API 的 `folderId` 显示为空；恢复文件夹后重新显示原位置。 |
| 标签与关系 | `content_asset_tags` 建立资产与标签的关联。`content_asset_relations` 保存资产间的显式关系。「我的标签」是 App 本机的最近使用记录。 |
| 来源 | `sourceKind` 记录资产首次产生入口，值见[六种来源](#资产列表来源)。`sourceRef` 指向原文或原件。索引的 `source_type` 表示来源记录类别。 |

## 新用户默认资产

管理后台「配置 → 新用户默认资产」允许产品新增、编辑和停用多条配置，查看只读历史版本。支持文档（Markdown 正文同时生成原文件）、自由创作、链接、图片和音频。初始配置为《你好，我是花火，你的 AI 创作搭档》，保留提供的欢迎文案及帮助链接。每次内容或启用状态变更使用一个新的不可变内容 ID；历史内容允许读取，禁止修改或删除。启用配置只用于首次创建账号，不回填旧账号。

首次登录事务内批量写入账号自己的 `content_assets`、正文引用、资源引用和内容变更游标，正文仅记录当前 `default_content_asset_versions.id`，成功登录后的原有资产列表立即可见。`default_content_asset_files` 保存共享原文件的位置、大小和摘要，原文件存放于私有 OSS，[存量迁移](runbooks/default-asset-oss.md)完成后不保留数据库原文件字节，每个账号持有自己的 `Resource`，通过已有 playback 接口获得短时签名预览地址。配置修改不覆盖已经生成的资产，旧版本原件保留供已有用户预览。共享原件不计入用户独占对象存储容量。

新建时 `default_asset_unedited=true`，正文由 PostgreSQL 只读视图解析共享版本引用，跳过文档解析、自动纲要、知识图谱及 Milvus、Manticore 索引。改名或移动不会使其进入索引，用户实际修改正文、纲要等内容或资源引用后，在现有资产更新事务中物化本人正文、清除共享引用与该标记并沿用普通资产后续处理。文档正文修改在启用 Manticore 时沿用已有文档版本保存流程，其他类型沿用当前已启用的资产索引流程。普通资产列表的 PostgreSQL 关键词筛选仍可查到自己持有的默认资产。

2026-12-20 隔离 PostgreSQL／Redis 演练从迁移 0068 到 0069 并重复执行无待迁移。首次注册、共享版本引用与版本只读、预览签名、用户正文编辑、索引调度、资源释放及原有资产读写共 149 项集成测试通过，Manticore 文件编辑调用使用本地方法替身验证。 [首次登录与配置回归](../tests/integration/identity.test.ts) · [原件生命周期回归](../tests/integration/storage.test.ts)

## 写入入口

- `/api/v1/content-assets` 管理资产，`content-asset-imports` 导入可编辑纯文本或 Markdown 并创建资产。详情返回正文和资源引用，列表返回元信息和预览。 [接口对照](contract-compatibility.md)
- 通用上传完成后交付可供业务认领的 `resourceId`。资产可引用录音、PDF 或其他原文件。 [上传与资源](runbooks/user-storage-layout.md)
- `/api/v1/rag/ingestions` 和 `/api/v1/text-ingestions` 当前分别保存独立的文件解析记录和文本导入记录，用于各自的状态与检索。形成可管理的资产时，由业务调用资产写入入口。 [文件入库](runbooks/rag-url-ingestion.md) · [文本入库](runbooks/text-ingestion.md)

## 统一资产详情

资产详情和分栏中的已保存正文、纲要、深度洞察，录音的已持久化转写（全文及分段），资产标签和账号标签分页复用 Redis，最长保留 7 天。按账号、读取用途和资源/游标隔离，每种读取用途最多保留 8 个记录，单条缓存不超过 256 KiB。提交成功后通过资产变更通知删除对应 Redis 记录，缺失通知时下次读取仍根据当前修改标记拒绝旧值。未被访问的记录到期回收。

继续使用当前会话、资产归属和 PostgreSQL 原有的修改依据。正文编辑、后台生成、转写校对、说话人改名、标签变化后旧缓存立即不可用。缓存命中可跳过对应正文、转写或标签的读取查询；生成进度、资源访问权限、签名 URL 和共享外部文件正文的读取沿用实时校验。Redis 不可用、未命中或载荷格式无效时回源，写入缓存安排在数据库事务提交并释放连接之后。

列表返回 `assetKind`、`contentStatus` 和短预览。打开资产时，`GET /api/v1/content-assets/{contentAssetId}` 在一次响应里返回最新 `contentStatus` 和 `content`。素材处理中返回 `200` 和 `content: null`，完成后重新读取同一路径即可取得内容。处理失败也沿用详情的 `200` 响应和 `failed` 状态。

| `assetKind` | `content` 数据 |
| --- | --- |
| `creative` | `text` 为已保存的 Markdown。空白草稿返回空字符串，可直接进入编辑。 |
| `audio` | `text` 为校对后的完整转写，`format` 为 `text`，`transcription` 提供转写 ID、内容版本、时长和语言。已有手写正文的音频也可返回 Markdown。 |
| `file` | 已保存的 Markdown 正文及可用原件引用。 |
| `link` | `sourceUrl` 为有效的 HTTP(S) 链接，并可附带已保存的正文。 |
| `image` | 已保存的说明以及关联图片资源，也可返回外部图片的来源地址。 |

通过图片入口新建笔记时，正文仅含 1 到 9 张已上传图片会触发后台「图片解读」。Worker 先读取 OSS 图片尺寸。宽高都不超过 8192 像素时提交原图，超限时只沿超限方向[按原始分辨率切片](image-interpretations.md#图片入口的长图处理)，不缩放。Agent 根据后台配置的提示词提取文字、描述场景或兼顾两者。正文保留上传的图片，服务端另按上传顺序保存 `original` 引用供轮播使用。全部解读成功后，正文在每张图下方展示对应的解读文字。直接上传纯图片默认只写回解读正文，用户仍可手动生成纲要。开启图谱时，以解读正文登记关联。[链接导入](acceptance/link-extraction.md)沿用原有流程。

新写入的图片解读保留 Markdown 标题、强调、列表、引用、表格、代码和普通链接。模型生成的额外图片、原始 HTML 和不安全链接按文本处理。若前一张图的解读没有闭合代码块，导致下一段被吞入，Worker 保留原图并将解读标为失败。旧单图 OCR 在原图下方追加识别文字。

2026-12-14 本地回归中，单图和九图用例均先复现了多余转义。修复后核对 `content.text`，Markdown 格式得到保留。相关单元与契约测试 95 项、隔离集成测试 15 项通过。集成测试使用真实 PostgreSQL、Redis、Server API 和 Worker，Agent 使用本地替身，OSS 离线签名。只读核对 App `535fcb2` 的图片分离与 Markdown 渲染路径，未运行 Flutter。[正文组装测试](../tests/unit/image-note-markdown.test.ts) · [图片任务测试](../tests/integration/document-extraction.test.ts)

原图在处理期间仍可查看。读取详情的可选字段 `data.ocrStatus` 可判断进度。 `processing` 表示解读中，`succeeded` 表示已写回正文，`failed` 表示处理失败，`no_text` 用于旧的单图 OCR 任务。某张图片解读失败时保留原图，用户处理期间修改的正文也会保留。历史资产不会补跑。

[图片导入测试](../tests/integration/document-extraction.test.ts)覆盖单图、九图、超长解读、模型失败、会话失效、处理中编辑及旧单图 OCR 回执。新任务不再创建首次纲要任务，旧版已排队的图片首次纲要任务由 Worker 跳过，不请求纲要模型。已生成的纲要不变。[链接导入测试](../tests/integration/content-assets.test.ts)另行验证小红书纯图笔记的解读和自动纲要。

存量单图 OCR 任务的本地回归继续使用项目的 `huahuo-doc-parse`。运行 `pnpm test:integration --photo-ocr-fixture=<目录>` 时，目录中放 `source.jpg` 或 `source.png`、回环服务地址 `parser-origin.txt` 和期望文字 `expected.txt`。Docling 容器通过 `host.docker.internal` 回调本机 API。测试保存 `docling-result.json` 与 `asset-result.json`。

2026-12-08 本地实测使用一张 1228 × 1280 的中文 JPEG 截图。花火 Docling 2.80.0（CPU，RapidOCR）回调返回一页，`ocr_used=true`，解析耗时 2.97 秒。资产详情保留原图及四段正文，`ocrStatus=succeeded`，该正文版本对应一条已排队的首次纲要任务。逐段核对发现部分折行处多出空格，末段句号遗漏。

音频资产在详情顶层返回 `data.durationMs`，例如 `"83500"` 表示 83.5 秒。优先读原音文件的时长，缺失时取对应转写的时长并换算为毫秒。两处都取不到时返回空字符串 `""`。即使 `content` 为 `null`，也可以读取顶层时长。其他资产类型省略该字段。已有的 `data.content.transcription.durationMs` 沿用整数类型。

链接原文卡片使用详情顶层的两个可选字符串。

- `data.subtitle` 取自链接识别时保存的原文标题快照，资产改名或编辑正文后仍保留。缺少快照、标题为空或标题与该渠道的通用占位文字相同时，省略此字段，客户端显示原文地址。
- `data.iconUrl` 返回小红书、抖音、哔哩哔哩或微信公众号的官网 HTTPS 图标。渠道优先取自导入记录，早期记录可按原文域名和已知短链域名识别。其他链接可使用资产关联的 `usage=icon` 图片直读地址。图标缺失或加载失败时使用默认链接图标，点击卡片打开 `content.sourceUrl`。 [接口实现](../src/modules/content-assets/routes.ts) · [链接导入回归](../tests/integration/content-assets.test.ts)

已核对 App `535fcb2` 的 `cd_content_asset_repository.dart` 和 `cd_import_analysis_preview.dart`。详情仓库已读取 `content.sourceUrl`。客户端还需读取这两个新字段，让同一张卡片使用图标和副标题展示、使用原文地址跳转。

首页列表的 `data.items[]` 也使用这套取值规则。每项都包含 `iconUrl` 和 `subtitle`，缺值的字段单独返回 JSON `null`。文件可返回已关联的图标，链接缺少副标题时客户端可展示 `sourceRef.id`。App `535fcb2` 的首页已读取 `iconUrl`，链接卡片文案仍取原文 URL，展示原标题还需读取 `subtitle`。 [Apifox 资产列表](https://app.apifox.com/project/8965877/apis/api-539018656)

原文卡片已用隔离的 PostgreSQL、Redis 和模拟链接解析服务验证。回归覆盖资产改名后保留原标题、老短链恢复渠道图标、缺少快照、资源图标失效及跨账号访问。四个官网图标另以匿名 HTTPS GET 验证可加载。 [资产详情契约](https://app.apifox.com/project/8965877/apis/api-539018659)

`content.resources` 包含可用于展示的已关联资源。支持直读的存储返回签名 `url` 和 `expiresAt`，其余情况用 `resourceId` 标识资源。内嵌图片继续在 Markdown 中渲染。

### 编辑正文与纲要

正文与纲要统一调用 [保存资产编辑](https://app.apifox.com/project/8965877/apis/api-539018661) `PATCH /api/v1/content-assets/{contentAssetId}`。仅提交有改动的分栏，每栏传完整 Markdown。省略的分栏保持原样，空字符串清空该栏。一次提交两栏时，服务端在同一事务中保存。也可同时修改标题。

| 场景 | 请求体 |
| --- | --- |
| 只改正文 | `{"parts":{"raw":"新正文"}}` |
| 只改纲要 | `{"parts":{"outline":"新纲要"}}` |
| 同时修改 | `{"parts":{"raw":"新正文","outline":"新纲要"}}` |
| 清空纲要 | `{"parts":{"outline":""}}` |

- 携带最新资产 `If-Match` 和本次操作唯一的 `X-Idempotency-Key`。返回对象形式的 `data.parts` 和新 `etag`。遇到 412 先刷新并核对冲突。手动编辑纲要保留已采用的模板来源与名称，重新采用生成结果时会替换手动内容。改正文保留已保存的纲要和洞察。
- 编辑正文和纲要均不允许新增图片。只允许保留或删除该栏已有图片。替换图片、增加同一张图片的出现次数或将图片移入另一栏，均返回 `400 CONTENT_ASSET_IMAGE_ADD_NOT_ALLOWED`。自有图片按资源 ID 核对，刷新签名不影响保存。链接资产已有的外部图片按原 URL 核对。首次创建图片笔记仍可上传原图。
- 图片笔记的轮播取 `data.content.resources` 中按上传顺序排列的 `usage=original` 图片。正文按 `data.content.text` 渲染，保留其中的图片。同一文件可同时有 `original` 和 `inline-image` 两种用途，轮播仅展示一次。删除正文中的一张或全部图片不会影响轮播，重新读取正文时不会补回已删除的图片。正文为空时 `text` 和 `format` 可为 null。列表的 `imageCount` 统计全部原图，`thumbnails` 按原图顺序返回前两张可用缩略图。清空正文或传空 `resourceRefs` 仍保留轮播原图。解读期间提交正文（包括清空）会使旧任务失效。
- 历史图片笔记在没有独立原图时，用导入记录与仍归本人、就绪且仍关联的图片匹配。导入输入缺失时对有导入记录或原文仍为首版的笔记按已有引用顺序回退。读取时保留原有 Markdown 并单独返回轮播原图，首次保存正文时将识别出的原件写入关联表。已保存为纯文字的正文保持原样，不根据轮播反推正文。没有批量回填，已经失去关联或已删除的文件无法通过该路径找回。

### 详情页按分栏加载

[读取资产详情](https://app.apifox.com/project/8965877/apis/api-539018659)时，按 `data.parts` 的顺序渲染 Tab。图片资产（`assetKind=image`）仅返回内容（`raw`）和深度洞察（`germination`），省略 `data.outlineSelection`。即使图片曾保存纲要，详情也不展示该入口，已保存的内容不变。其他类型仍返回内容、纲要和深度洞察，`outlineSelection` 为已采用的模板记录或 `null`。

| GET 路径（相对 `/api/v1/content-assets/{contentAssetId}`） | 展示字段 |
| --- | --- |
| 资产详情本身 | 直接展示 `data.content`。以 `contentStatus` 判断正文状态。原文版本取 `rawPartRevisionId`。每个 Tab 的标识和名称取自 `parts` 中的 `part` 和 `title`。 |
| `/parts/outline` | 仅在详情包含 `outline` 分栏时按需加载。`contentMarkdown` 为已保存纲要。展示名 `title` 来自已采用的模板版本。 |
| `/parts/germination` | `contentMarkdown` 为当前洞察。进入分栏时查询，点击生成时另行 POST。 |

两个生成分栏各自返回 `status`、`taskId`、`error`、`partRevisionId`、`contentSha256` 和资产 `etag`。仅在 `pending`（等待前置处理）或 `processing`（生成中）时轮询该分栏，建议每 2～3 秒一次。遇到 `idle`（尚未生成）、`ready`（已有结果）、`skipped`（处理已结束且无可展示结果）或 `failed`（失败）则停止。失败时读取 `error.code`、`error.message` 和 `error.retryable`。无对应任务时 `taskId` 为 null。历史分栏缺行时仍返回 200，修订标识为 `absent-{contentAssetId}-{part}`。缺少任务记录时，空分栏按 `idle` 展示。

纲要查询只跟踪当前原文版本对应的自动任务，优先展示用户已经保存的纲要。手动生成的候选用模板运行接口跟踪。创建、编辑与采用响应中的 `parts` 按分栏标识取值。编辑原始 Markdown 可读取 `GET /parts/raw`，音频的当前校对全文取详情 `content.text`。

纲要 Tab 直接显示 `part == "outline"` 这一项的 `title`。保存「智能纲要」后，即使又生成了「灵感记录」，Tab 仍显示「智能纲要」。保存「灵感记录」后才显示新名称。只修改原文会保留已采用的模板名。没有已采用的模板时显示「纲要」。

已核对 App 的 `main`（`b4bd1e4`）和 `develop`（`261ae5c`）。[详情页](https://github.com/kyriswu/huahuo-ai/blob/b4bd1e4ecd8e29d61649f6df48ae64d950c7a0ce/lib/features/home/presentation/cd_remote_asset_page.dart#L810-L845)仅在 [hasOutline](https://github.com/kyriswu/huahuo-ai/blob/b4bd1e4ecd8e29d61649f6df48ae64d950c7a0ce/lib/features/home/data/cd_content_asset_repository.dart#L508-L514) 为真时初始化纲要和模板入口。[Tab 列表](https://github.com/kyriswu/huahuo-ai/blob/b4bd1e4ecd8e29d61649f6df48ae64d950c7a0ce/lib/features/home/presentation/cd_import_analysis/cd_import_analysis_sections.dart#L141-L158)逐项使用服务端返回的分栏。

2026-12-07 在隔离 PostgreSQL 和 Redis 上验收了原音时长、转写回退、缺时长及纲要切换。迁移 `0023` 从测试环境已部署的 `0022` 演练升级，重复执行无待迁移项，业务库外键数为零。集成测试 572 项通过，8 项按条件跳过。已回读核对 Apifox 的详情字段与音频示例。[转写用例](../tests/integration/funasr-workflow.test.ts) · [纲要选择用例](../tests/integration/ai-templates.test.ts) · [Apifox 资产详情](https://app.apifox.com/project/8965877/apis/api-539018659)

用户通过 `POST /api/v1/content-assets/{contentAssetId}/insight` 发起一次性生成。成功过的洞察手动清空后，查询仍返回 `ready`。见[洞察状态与重试](acceptance/asset-insight.md)。

## 新资产首次自动生成智能纲要

| 新资产 | 后台首次处理 |
| --- | --- |
| 自由创作 | 创建时带有正文文字或图片，或空草稿首次取得正文。已有人工纲要时跳过首次自动生成。 |
| 直接上传的音频 | 成功转写并将全文写入资产。创建时已带转写文本的音频直接使用该文本。 |
| 直接上传的 PDF、DOCX、XLSX、PPTX、Markdown、TXT、CSV、HTML、HTM | 由共享文档任务异步处理原件，已解析版本直接复用。配置 Manticore 时，正文分片存入 Manticore，PG 保存共享引用与摘要。默认跳过智能纲要。 |
| 首页导入的纯图片 | 图片解读完成后写回正文。默认纲要保持空闲。 |
| 其他文件 | 保留原件。导入时已携带正文的文件沿用该正文生成首次智能纲要。 |

自动任务使用已发布的 `smart_outline`。自由创作在任务准备时再次核对原文版本和空纲要。生成后，如果原文版本仍然相同且纲要从未被用户编辑或选定，服务端自动采用结果。App 下次读取详情时，纲要 Tab 随已采用的模板显示「智能纲要」。用户在生成期间另存纲要时，保留其选择，自动生成的结果仍可在当前原文的已整理列表中查询。

自动纲要、手动纲要与深度洞察共享正文输入组装。标题、原文文字、图片说明和每张原图按正文位置进入同一次模型生成。正文中的 `KBIMAGE` 按账号批量解析并签名，Agent 接收公网 HTTPS OSS 地址。相同资源只需签名一次，重复出现的位置仍按原文保留。公开链接中的外站图片通过受控下载和临时 OSS 转存取得同类地址，任务结束后交由临时上传清理器回收。原文与资源 ID 不随生成改变。文字超过 50,000 个 UTF-16 码元、图片不可读或格式不支持时保留原文，纲要任务或手动请求报告具体错误码。[图文纲要与洞察用例](../tests/integration/asset-template-images.test.ts)

只有新版创建流程显式启用首次处理。再次编辑历史草稿或完成历史音频的转写都不会补跑。智能纲要沿用 50,000 个 UTF-16 代码单元的输入上限。小型 PDF 和符合条件的文本先走轻量解析。提交到解析节点时仅 PDF 开启 OCR，关闭图片导出。共享文件解析沿用解析产物 16 MiB 上限。无可提取文字或超出解析上限时，保留原件并报告解析失败。其它资产沿用既有正文上限。旧版二进制 Office 文件（DOC、XLS、PPT）也只保留原件。解析返回前若原件被替换、正文已被用户编辑或资产已删除，后台会丢弃过时结果。

App 源码 `535fcb2` 的文件导入会先提交原件引用和空正文。后台写回正文及采用纲要都会推进资产版本。App 分别读取正文详情和纲要。当前详情页仅在 `contentStatus=processing` 时轮询，已经打开的笔记或文件页面可能需要重新进入才能看到新结果。 [首次保存与采用用例](../tests/integration/recording-processing.test.ts) · [音频转写用例](../tests/integration/content-asset-asr.test.ts) · [文件解析用例](../tests/integration/document-extraction.test.ts)

## 原始音频附件

音视频导入或录音上传完成后，取完成响应中的 `data.resource.resourceId`。创建音频资产时传 `assetKind: "audio"` 和 `resourceRefs: [{ resourceId, usage: "original" }]`。服务端在创建事务中认领文件，把附件及用途写入已有的 `content_asset_resource_refs`，并登记资源引用。资源元数据保存在 `resources`。 [资产路由](../src/modules/content-assets/routes.ts) · [引用写入](../src/modules/content-assets/content-asset-images.ts)

`parts.raw` 存纯文本或 Markdown 正文。音频分段校对成功后，该字段同步为当前转写全文。音频页面从统一详情的 `data.content.text` 取得当前全文，且可直接使用 `data.content.resources` 中可用的播放地址。原有播放接口可按 `resourceId` 刷新签名。 [播放接口](../src/modules/storage/routes.ts)

## 录音转写详情与单段保存

录音和上传视频的转写详情使用 `GET /api/v1/content-assets/{contentAssetId}`。有可用转写时，`data.content.transcription.segments` 按保存顺序返回各段。各段均包含以下字段。

| 字段 | 说明 |
| --- | --- |
| `segmentId` | 由转写 ID 和原始分段序号组成的稳定标识。 |
| `revision` | 此段文字的当前版本，未校对时为 0。 |
| `startMs`、`endMs`、`text` | 相对音频起点的整数毫秒和当前转写文字。 |
| `speakerId` | 同一次转写内的发言人标识，例如 `speaker_0`。缺少标识时为 `null`。 |
| `speakerNumber` | 按发言人首次出现的顺序从 1 编号，同一标识共用一个序号。缺少标识时为 `null`。 |
| `speakerName` | 本段已保存的自定义显示名称。值为 `null` 时，App 可显示「发言人 1」或「未知发言人」。 |

无分段时返回空数组，可展示 `data.content.text` 全文。尚无可用转写时，`content` 可为 `null` 或省略 `transcription`。

### 保存发言人显示名称

`PATCH /api/v1/content-assets/{contentAssetId}/transcription/speaker-name` 需要资产所属账号登录。传资产详情的 `etag` 作为 `If-Match`，并传 `X-Idempotency-Key`。

| 操作 | 请求体 | 保存范围 |
| --- | --- | --- |
| 仅修改这段 | `{"scope":"segment","segmentId":"<详情中的 segmentId>","speakerName":"嘉宾"}` | 仅指定分段，支持缺少发言人标识的分段。 |
| 修改全部 | `{"scope":"speaker","speakerId":"speaker_0","speakerName":"嘉宾"}` | 当前转写内该标识对应的全部分段，覆盖此前的单段名称。 |

名称去除首尾空白后需有 1 至 128 个字符。成功返回 `data.etag`、`data.speakerName` 和 `data.updatedSegmentCount`。重复设置相同名称返回变更段数 0 和当前 `etag`。使用相同请求和幂等键可重放原结果，旧 `If-Match` 返回 `412 CONTENT_ASSET_REVISION_MISMATCH`。

服务在同一事务内保存转写 JSON、推进资产版本并写入内容变更事件。发言人标识、序号、原始回执和文字校对版本沿用已保存的值。历史录音使用原始分段顺序派生编号，在首次保存改名时按需写入现有资产转写 JSON。 [Apifox 改名接口](https://app.apifox.com/project/8965877/apis/api-546414697) · [Apifox 详情接口](https://app.apifox.com/project/8965877/apis/api-539018659)

### 读取全文与校对文字

2026-12-03 核对 App 源码，`cd_remote_asset_page.dart` 仍将 `detail.raw` 作为单段展示。App 需解析上述数组，逐项构造 `CDImportAnalysisSegment(text: segment.text, timestamp: Duration(milliseconds: segment.startMs))`。已有展示组件支持此时间戳。本次仅调整服务端统一资产详情，以下两个全文读取接口保持不变。

2026-12-09，隔离 PostgreSQL 和 Redis 的集成套件通过 609 项、跳过 9 项。其中 FunASR 工作流使用本地替身，通过 13 项。详情回归覆盖多位说话人、校对后保留标识、历史分段缺少标识时返回 `null`、6000 段长录音、空分段及跨用户访问。Apifox 已回读确认字段定义及字符串和 `null` 示例。 [集成测试](../tests/integration/funasr-workflow.test.ts) · [Apifox 资产详情](https://app.apifox.com/project/8965877/apis/api-539018659)

`GET /api/v1/content-assets/{contentAssetId}/transcription` 一次返回已保存的纯全文 `text`、标题、创建日期、来源、内容状态、`resourceId`、音频时长和语言码。服务直接读取全文供前端渲染。处理中 `contentStatus` 为 `processing`，`text` 和 `contentRevision` 为 `null`。历史结果缺少语言码时，`language` 为 `null`。播放地址、标签、纲要和深度洞察沿用资源播放、资产标签及 `outline` / `germination` 部分接口。

[校对音频转写分段](https://app.apifox.com/project/8965877/apis/api-548449854) 使用 `PATCH /api/v1/content-assets/{contentAssetId}/transcription/segments/{segmentId}`，携带 `X-Idempotency-Key` 并传 `{"text":"已校对的文字","revision":0}`。版本来自该段，过期返回 `409 TRANSCRIPT_SEGMENT_REVISION_CONFLICT`。成功返回 `segmentId`、`text`、`revision`、`contentRevision`、`rawPartRevisionId` 和 `etag`。同一事务更新转写分段、全文、raw、资产版本和内容变更事件，启用资产索引时同步调度刷新。保留发言人、时间戳及 FunASR 原始结果。校对后不自动重新生成纲要或洞察，已完成的录音卡不会重新提示开始。已有转写的音频直接通过资产 PATCH 写 `parts.raw` 返回 `409 TRANSCRIPT_SEGMENT_EDIT_REQUIRED`。

`GET /api/v1/content-assets/{contentAssetId}/transcription/text` 返回同一版本的纯全文 `text`、`transcriptionId` 和 `contentRevision`。内容版本以十进制字符串返回，每次成功校对保存推进一次。

首次转写成功后发布正文。开启自动声纹且需要匹配时，待整轮匹配结算（60 秒预算，包含排队和重试）再发布逐字稿与已确认姓名。未命中的说话人保留原编号。启用资产索引时，符合长度上限的新正文会与索引任务一起提交，索引发布后即可搜索。首次转写和校对都使用资产 `raw` 的对应版本，任务由 Worker 异步处理。 [接口定义](../src/modules/funasr/transcript-routes.ts) · [存储与读取](../src/modules/funasr/transcript-data.ts)

## 资产列表与分页

`GET /api/v1/content-assets` 按当前账号的资产创建时间倒序读取，每页 20 条。相同时间按资产 ID 倒序，处理状态、正文和纲要的修改不会改变时间位置。游标保留 PostgreSQL 创建时间的微秒精度并绑定账号与筛选条件。首屏不传游标，续页原样传 `nextCursor`。旧的更新时间游标或不匹配游标返回 400 `CONTENT_ASSET_CURSOR_INVALID`，从首屏重新查询。

普通浏览页按账号、游标、类型与来源的配对、录音设备绑定缓存到 Redis，最长保留 24 小时。数据库按创建时间和资产 ID 倒序分页；每个账号在每个服务版本最多占用 32 个页槽，默认首页独占一个。其余槽被覆盖时，下次按原筛选条件重建。只缓存实际请求过且不超过 256 KiB 的页。

每次读取核对登录会话、账号内容变更游标和有效设备绑定。新建、编辑、移动、删除、恢复以及写入资产的后台任务会推进账号游标。账号内容或绑定变化后，旧页失效，由下一次查询重建。类型和来源筛选图标复用跨账号的首页配置缓存；后台修改图标只刷新对应配置。同一实例内的并发回源可合并。处理进度、链接展示和媒体可访问性根据当前状态批量读取；文件名、全文搜索与按 ID 指定卡片的刷新直接读取最新数据。支持 gzip 的客户端读取 2 KiB 及以上的列表 JSON 时使用 gzip 传输。

列表先从时间索引取最多 21 个候选 ID，再批量补充前 20 张卡片的摘要、标签、媒体与进度，最后一个候选用于判断续页。普通列表复用 `content_assets_graph_recent`。迁移 0072 增加 `content_assets_kind_recent`，以账号和类型定位时间有序的区段。多选类型时合并各类型最多 21 个候选，避免为获取少量稀有类型的资产扫描整段其他类型数据。

对已知资产可重复传入 `contentAssetId`（1 至 20 个 UUID）读取最新卡片。支持同样的筛选条件，未找到、已删除或不在当前账号及筛选范围的 ID 不返回，`nextCursor` 固定为 null。与 `cursor` 同传或传入无效数量和格式返回 400 `BAD_REQUEST`。客户端可用于收到变化提示、详情编辑和断线后的处理状态核对。

## 资产列表关键字搜索

`GET /api/v1/content-assets?keyword=活动复盘` 查询当前账号的有效资产。搜索只需传 `keyword`。`name` 限于标题和原文件名。同传两个参数返回 400 `BAD_REQUEST`。不搜索时省略该参数。参数最多 100 个字符，首尾空白会被忽略，空串、纯空白和含空字符的值返回 400 `BAD_REQUEST`。

标题、原文件名、当前正文（`raw` 保存的 Markdown 全文）或关联标签显示名称任一处命中即可。已索引的文件正文由 Manticore 按分词匹配，同一分片中的命中词可以不连续。其他字段按不区分大小写的子串匹配，`%` 和 `_` 按字面处理。多处命中只返回一条资产。纲要和深度洞察不参与匹配，查询不依赖向量索引。

可叠加 `assetKind`、`sourceKind` 和 `bindingId`。先筛选再按创建时间倒序分页。切换搜索词或其他条件时从首页重新查询，复用不匹配的游标返回 400 `CONTENT_ASSET_CURSOR_INVALID`。

传入 `keyword` 时，每条 `data.items[]` 增加 `match`，按标题 `title`、标签 `tag`、正文 `content`、原文件名 `fileName` 的优先级选一处。普通列表和仅传 `name` 时省略该字段。`preview` 保持原来的正文开头或文件概览，标签顺序不变。

例如搜索「营销」时，命中位置可能远在预览之后。搜索卡片可优先展示以下 `match` 中的 `snippet`。

```json
{
  "source": "content",
  "snippet": "…后续需要针对新客户调整营销策略。",
  "highlights": [{ "start": 12, "end": 14 }]
}
```

`snippet` 是最多 120 个 Unicode 字符的纯文本，包含可能出现的省略号。命中 Markdown 链接地址等隐藏内容时可只返回命中原词。`highlights` 相对该片段按 UTF-16 计数，包含 `start`、不包含 `end`。上例 `snippet.substring(12, 14)` 为「营销」。文件正文分词命中时可有多个区间。单行卡片裁切时应保留命中区域，按 ID 刷新搜索结果时需同时传原 `keyword`。

[列表与标签回归](../tests/integration/content-asset-pagination.test.ts) · [文件正文与原文件名回归](../tests/integration/document-extraction.test.ts) · [片段边界](../tests/unit/content-asset-match.test.ts)

## 资产分类

资产首次产生入口保存在 `content_assets.source_kind`。原件上传可选传来源，首次认领后保存在 `meta.sourceKind`。原件上传仍接受 `home`、`chat`，资产创建只接受下表中的六个来源。链接、文档、音轨提取和录音处理沿用现有任务与原件关系。`sourceRef.kind` 保留引用类型，如 `link`、`import`、`video`。

`AssetKind` 是代码中定义的全局资产分类，创建、列表、详情、搜索 Schema 和索引元数据共用同一个枚举。资产行直接保存 `content_assets.asset_kind`，PostgreSQL 通过 `CHECK` 约束校验，Milvus 使用同名字符串字段。类型的来源是公共契约中的 `assetKinds`。 [公共契约](../src/contracts/asset-kind.ts)

新增分类时，在公共枚举追加稳定的值，确保可存入 Milvus 现有 32 字节字段，并追加一条 PostgreSQL 迁移扩展 `CHECK`。更新已有客户端接口文档。需要给存量资产重新分类时，再评估对应的数据迁移与索引元数据刷新。隔离集成测试核对最新 PostgreSQL 约束与代码枚举。 [约束回归](../tests/integration/content-asset-pagination.test.ts) · [迁移和索引刷新](runbooks/milvus.md#0026-链接资产分类同步)

## 创建资产时提交来源

客户端在创建请求体中传入必填字符串 `sourceKind`。文件上传完成后仍用 `resourceId` 关联原件。编辑资产不会改变来源。

25 个入口按 `assetKind` 与 `sourceKind` 去重为 12 个组合。共享组合的入口无法再靠这两个字段细分。

| 上传入口 | `assetKind` | `sourceKind` |
| --- | --- | --- |
| 首页上传相册图片、拍照、文件中的图片 | `image` | `home_upload` |
| 首页上传 Word、Excel、PPT、PDF、MD、TXT | `file` | `home_upload` |
| 首页上传音频、视频文件或相册视频转音频、现场内录或外录 | `audio` | `home_upload` |
| 首页手动粘贴或剪贴板识别链接 | `link` | `home_upload` |
| 首页记录灵感（文字、听写） | `creative` | `home_upload` |
| 自由创作保存稿件 | `creative` | `free_create` |
| AI 会话保存图片 | `image` | `ai_chat` |
| AI 会话保存文件 | `file` | `ai_chat` |
| AI 会话保存回复 | `creative` | `ai_chat` |
| 外部世界保存链接 | `link` | `external_world` |
| 今日选题保存链接 | `link` | `daily_topic` |
| 录音卡同步 | `audio` | `recorder_card` |

以下 POST 路径均相对 `/api/v1`。

- `/content-assets` 接收上表除录音卡以外的组合。建议显式传入 `assetKind`。省略时，`external_world` 和 `daily_topic` 推断为 `link`，其他可用来源推断为 `creative`。
- `/content-asset-imports` 将纯文本或 Markdown 保存为 `file`，允许 `home_upload`、`ai_chat`。
- `/link-extractions` 允许 `home_upload`、`external_world`、`daily_topic`。Worker 从任务还原来源。旧队列中缺失来源或携带旧值 `link` 的任务按首页导入处理。
- `/video-transcriptions` 接收 `home_upload` 和原视频资源 ID。视频提取、转写、重试和原件保护按任务及资源关联判断。客户端本地提取后通过通用创建提交的音频不会触发服务端提取视频。
- `/recorder-recordings` 只接收 `recorder_card`，并核对设备绑定、录音键和上传回执。

首页导入音视频时，通过 `/content-assets` 提交的音轨按 [App 默认标题格式](acceptance/content-asset-titles.md#首页音视频导入2026-12-29) 判断是否自动命名。通过 `/video-transcriptions` 提交原视频时，省略 `title` 可先用源文件名，等转写正文发布后异步命名。显式提交的标题始终保留。命名不阻塞正文就绪，刷新列表或详情可读取最新的 `title` 和 `etag`。

缺失来源、未知来源或与入口、资产类型不匹配返回 400 `BAD_REQUEST`。通用创建接口传 `recorder_card` 返回 400 `CONTENT_ASSET_SOURCE_RESERVED`。同一幂等键改传其他合法来源返回 409 `IDEMPOTENCY_CONFLICT`。

`POST /api/v1/content-assets/search` 的 `sourceKinds` 可选，最多 20 项，使用相同的六个来源值，匹配任一值。存量记录保留原始来源，不会因新来源筛选自动归类。[来源定义](../src/contracts/asset-source.ts) · [写入测试](../tests/integration/content-assets.test.ts)

## AI 回复沉淀

HuoX 主会话回复沉淀使用 `ai_chat` 的 `creative` 资产，携带 `chatSource` 及非空 `parts.raw`。Server 根据原生会话和回复 ID 计算 `chat_msg:` 加 `SHA256(JSON.stringify([threadId, messageId]))` 的小写十六进制摘要，写入现有 `content_assets.source_id`。App 仅提交原生线程 ID 与回复 ID，省略 `sourceId`。

同一用户同一回复共用 PostgreSQL 事务锁。持锁后按用户、来源、类型和标识读取现有资产，包含已删除的记录。首次创建与写入来源同事务提交。没有新增唯一索引，后续写入相同来源的入口必须复用这段逻辑。详见[保存与历史联调](acceptance/chat-history-management.md#聊天回复沉淀)。

## 资产列表来源

`GET /api/v1/content-assets` 每页（包括空页）均返回 `data.assetKinds` 和 `data.sourceKinds`。前者按图片、文件、音频、链接、文字排列。后者每个来源只出现一次，`kind` 数组列出该来源支持的资产类型。选中来源时只启用数组内的类型，选中类型时只启用数组包含该类型的来源。

| source | label | kind |
| --- | --- | --- |
| `home_upload` | 首页 | `image`、`file`、`audio`、`link`、`creative` |
| `free_create` | 自由创作 | `creative` |
| `ai_chat` | 聊天页 | `image`、`file`、`creative` |
| `external_world` | 外部世界 | `link` |
| `daily_topic` | 今日选题 | `link` |
| `recorder_card` | 录音卡 | `audio` |

两组 `icon_url` 从公开、已发布的 AppConfig 读取。`home_asset_filter` 按配置项的 `kind` 匹配资产类型，`asset_source_filter` 按配置项的 `kind` 匹配 `source`。取不到图标时返回空字符串，仍保留筛选项。

列表查询可单独传 `assetKind` 或 `sourceKind`，重复同名参数可匹配任一值。两者同时传时按各自出现顺序配对，匹配任一完整组合。每个参数最多传 12 个值，两个数组长度不一致或枚举值无效时返回 400 `BAD_REQUEST`。不筛选时省略两个参数。

- 首页上传图片和 AI 会话文件用 `?assetKind=image&sourceKind=home_upload&assetKind=file&sourceKind=ai_chat`。
- 外部世界和今日选题链接用 `?assetKind=link&sourceKind=external_world&assetKind=link&sourceKind=daily_topic`，须保留两个 `link`。
- 续页允许对完整组合重新排序或去重，改动配对后沿用原游标返回 400 `CONTENT_ASSET_CURSOR_INVALID`。传入 `bindingId` 时仍只查询本人指定录音卡的资产。

当前 App 的 `cd_content_asset_repository.dart` 仅发送类型集合。同时筛选类型和来源时，应把选中的有效组合展开为两组等长参数，避免分别去重。[列表回归](../tests/integration/content-asset-pagination.test.ts)

## 资产内容状态

列表中的每项资产和详情均返回 `contentStatus`，由服务端写入 `content_assets.processing_status`。自由创作、图片、音频、文件和链接共用同一组状态。资产的 `state` 记录是否软删除，原文件的上传状态由 `Resource` 管理。 [公共契约](../src/contracts/content-status.ts)

| 值 | 含义 |
|---|---|
| `draft` | 撰写中，或资产所需内容尚未就绪且没有正在处理的任务。 |
| `processing` | 后台任务正在处理资产内容。 |
| `ready` | 资产所需的内容已就绪。 |
| `failed` | 后台任务处理资产内容失败。 |

保存非空原文或成功导入纯文本／Markdown 后进入 `ready`。启用 FunASR 时，创建类型为 `audio`、原文为空且只关联一份 `usage: "original"` 原始音频 Resource 的资产会同时创建转写任务并进入 `processing`。未提交转写的空白资产为 `draft`。排队、等待 GPU、转写、结果查询兜底和声纹匹配期间保持 `processing`。转写可发布时原文与 `ready` 在同一事务保存，声纹未命中或超时仍可发布，转写最终失败时写入 `failed`。 [回调与查询兜底](runbooks/funasr-compute.md#异步转写接口与长音频)

仅修改标题或移动文件夹会保留正在进行的转写。手动保存原文、更换原始音频或软删除会使待写回的转写失效，避免迟到结果覆盖现有内容。搜索索引独立管理任务状态。 [接口对照](contract-compatibility.md#p06-个人资产文件夹检索与图谱)

## 搜索与观测

*Hybrid search* 对应 `hybrid`，支持关键词和向量召回。*Keyword search* 对应 `keyword`，使用关键词召回。业务来源决定表与集合，搜索模式决定索引能力。[文件资产关键词索引](runbooks/manticore-file-assets.md)中，`asset_kind=file` 的解析版本的概要由 PostgreSQL 保存，正文分片由 Manticore 保存并做关键词召回，聊天附件可引用同一版本。音频、图片、自由创作、链接继续使用 Milvus 的 `hybrid` 索引。独立文件和文本导入入口已退役，文件通过共享解析任务入库。 [索引与查询](runbooks/milvus.md)

资产搜索入口为 `POST /api/v1/content-assets/search`，按资产返回结果。查询正文片段用 `POST /api/v1/kb/content-assets/query`。资产查询的指标标签为 `operation="content_asset_query"`，结构化日志使用 `sourceType="content_asset"`，任务按 `kb.content-asset-index`、`kb.content-asset-cleanup` 和 `content-asset.tag-extract` 观测。 [指标说明](observability/metrics.md)

## 正文编辑与索引复用

资产原文更新后按当前版本重新生成分块范围。混合索引根据分块正文哈希、向量化输入哈希、相同块出现次数和索引配置计算稳定点 ID。已有可用点直接复用，向量化和写入只处理本次缺失点。新构建完整写入后发布，随后清理旧版本独有的点。原文修订变更到新构建发布之间，查询会暂时排除该资产。文件资产的正文版本由共享文件解析或单独编辑发布。 [索引执行](../src/modules/kb/jobs.ts) · [版本筛选](../src/modules/rag/query-service.ts)

隔离 PostgreSQL、Redis 和 Milvus 实测四个章节。单改一个独立章节只向量化一块，复用三块，替换后的旧点从集合中查询不到。删除一个独立章节时向量化零块，其余点 ID 一致，删除点从集合中查询不到。切分验证中，修改重叠区的一个字符影响两块，修改标题会改变该节各块的向量化输入。 [集成用例](../tests/integration/knowledge-base.test.ts)

## 无正文检索

Server 的 `sparse-v1` 集合保存向量、稳定分块 ID 和筛选字段。非文件资产使用稠密与稀疏向量，文件正文由 Manticore 查询。Milvus 返回点 ID 和分数，Server 从权威正文批量取片段并校验当前修订。旧部署使用原生 BM25，经测试维护切换后使用稀疏向量。 [集合切换与验收](runbooks/milvus-textless-search.md)

### 资产搜索集合

使用混合索引的资产由 `KB_CONTENT_ASSET_HYBRID_COLLECTION` 指定完整的集合名，默认是 `huahuo_kb_content_asset_hybrid_chunks`。集合保留 `chunk_id` 主键、`source_id`、`user_id`、`asset_kind`、`created_at`、`updated_at`、`build_id`、`sparse_vector` 和 FP16/1024 的 `dense_vector`。`build_id` 记录写入批次。正文由 PostgreSQL 按命中的 `chunk_id` 回读。Milvus 先按账号、可选资产类型和时间筛选，PostgreSQL 再校验账号、当前正文和其余条件。时间以资产的 UTC 毫秒时间戳存储。

创建资产、读取列表和详情、搜索筛选共用 `audio`、`image`、`file`、`creative`、`link` 五个分类值。服务端把 `assetKind` 存为 PostgreSQL 的 `asset_kind`，使用混合索引时 Worker 将该值同步到 Milvus 同名字段。搜索可传 `assetKinds`、`from`、`to` 和 `timeField`。时间范围含端点，`timeField` 默认是 `updated_at`，也可指定 `created_at`。RAG 查询通过 `filters` 传递这些字段。文件资产支持相同的资产类型和时间筛选。

切换前需在目标 Milvus 预建和加载新集合，并核实支持部分更新。0025 遇到遗留资产索引或未结束索引任务会停止。测试／开发共享库已核对无旧资产，维护时排空旧写入方后再次确认。

## 录音卡默认标题（2026-12-24）

App 535fcb2 上传音频时按文件格式补齐扩展名，归档时默认沿用录音卡记录名。转写成功且原音有效时，标题与原文件名或该录音的 `recordingKey` 完全一致才参与自动命名。[调用链与验收](acceptance/content-asset-titles.md#录音卡原始名称2026-12-24)
