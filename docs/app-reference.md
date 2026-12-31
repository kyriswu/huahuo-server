## 供应商告警卡片（2026-12-31）

只读核对 App `535fcb2` 的 `lib/features/home/data/cd_content_asset_repository.dart` 第 25、1145、1320 行。链接解析和原文地址的客户端契约保持不变。未运行或修改 App。

## 采集按接口自动切换与 DataXAPI（2026-12-31）

只读核对 App `535fcb2` 的 `lib/features/home/presentation/cd_home_page.dart:79`「今日推送」入口，文件 SHA-256 为 `1ba1c32ebccaa83b86e803508658f6ace3b5b6f154b0cc83938afe3ced8ee639`。供应商配置、接口健康、调用记录与搜索进度留在管理后台和服务端。客户端无需传供应商标识、游标或凭据，公开 API 契约未变。未运行或改动 App。

## 验证码回执顺序（2026-12-31）

只读核对 App `535fcb2` 的 `lib/features/auth/data/cd_http_auth_repository.dart` 第 48–61、81–89 行（SHA-256 前 16 位 `4ec571e9fc41c39e`）和 `presentation/cd_login_page.dart` 第 169–190 行。发码成功后保存 `smsRequestId` 并启动倒计时，登录提交该票据和验证码。申请序号只在服务端使用。未修改或运行 App。

## 供应商接口健康检查（2026-12-31）

只读核对 App `535fcb2` 的 `lib/features/home/data/cd_content_asset_repository.dart:25,1145,1320`。资产导入仍走原有链接解析任务，原文访问仍传 `sourceUrl`。飞书告警仅由维护 Worker 发送，未运行或改动 App。

## 采集调用记录（2026-12-31）

只读核对 App `535fcb2` 的 `lib/features/home/data/cd_content_asset_repository.dart:313`，文件 SHA-256 为 `40932289ac5989b3bc46cc9d2a79938e151930e2dc109b37929d97b3ba70f481`。费用查询、价格设置和三平台比价仅在管理后台使用，资产读取契约未改。未改动或运行 App。

## 登录限流（2026-12-30）

只读核对本机 App `535fcb2`，认证目录无本地改动。`lib/features/auth/data/cd_http_auth_repository.dart:53,84,347` 提交短信与登录请求，读取 `Retry-After`。`lib/features/auth/presentation/cd_login_page.dart:198–203,265–271,675` 在发送受限时按响应头倒计时，在错码超限时清除票据并提示重新获取。当前提示未显示登录锁定时长，重新申请时由发送接口返回剩余时间。未改动或运行 App。

## 原文访问仅传 sourceUrl（2026-12-29）

发布前核对远端 Flutter `main` 的 `lib/core/network/cd_api_client.dart`（文件版本 `8696db6a`）。它仍提交 `sourceType`、`sourceId` 和可选 `topicId`，切换后原文按钮会收到 400。测试环境已确认结束旧参数联调，先切后端，App 随后改为提交原始网址。本次不支持旧测试包的原文按钮。其他页面依赖的 7 个接口保持原样。此顺序仅适用于本次测试，不能用于判断生产兼容性。

本机 App `535fcb2` 的 `lib/features/home/data/cd_content_asset_repository.dart:1145` 读取链接资产的 `content.sourceUrl`，缺失时取 `sourceRef`。资讯使用已有 `sourceUrl`。客户端团队只需将原始网址作为单一查询参数，关闭自动重定向，收到 302 后由 WebView 单独加载 Location。此次未修改 App。[接入说明](acceptance/external-links.md#接入方式)

## 资产自动命名（2026-12-29）

只读核对 App `main@535fcb2`，工作树干净。以下路径相对 `lib/features/`，括号内为 SHA-256 前 16 位。

- `cd_record_card/cd_record_card_sync.dart:258–269`（`507ed89cd0ba0422`）以录音键作为默认标题。`cd_record_card/data/cd_recorder_bindings_repository.dart:157–170`（`b7a337ddf6b128c7`）提交归档请求并读取处理状态。
- `home/data/cd_audio_entry_upload.dart:71–75`（`de3dbce33e954894`）提交录音标题。`home/data/cd_photo_asset_import.dart:11,58`（`e812d653cae7afbb`）使用“图片笔记”。沿用现有请求，未修改或运行 App。
- `home/presentation/cd_home_page.dart:1617–1656`（`1ba1c32ebccaa83b`）在本地导出音轨。`inspiration/data/cd_inspiration_store.dart:34–47,346–361`（`b980fd166f44bdf2`）为文件音频、文件视频和相册视频分别使用 `audio_`、`video_`、`album_video_`，后接毫秒时间戳和临时目录标识。App 根目录 `test/cd_audio_entry_upload_test.dart`（`7ccc7983cc781fba`）含导入示例。
- `home/data/cd_content_asset_repository.dart:537–554,582–597`（`40932289ac5989b3`）这个本地版本仍为导入音轨省略来源，为手机录音传旧值 `recording`。当前接口要求 `sourceKind=home_upload`。服务端按现行契约测试，未放宽来源校验，未用真机验证当前安装包。

## 资产列表搜索命中片段（2026-12-29）

只读核对 App `535fcb2`，工作树干净。路径相对 `lib/features/home/`，括号内为 SHA-256 前 16 位。

- `data/cd_content_asset_repository.dart`（`40932289ac5989b3`）第 1051–1074 行列表请求只传游标、类型和录音卡绑定 ID，第 1298–1356 行读取标题、预览及标签，可忽略新增字段。
- `presentation/cd_home_page.dart`（`1ba1c32ebccaa83b`）第 2200–2207 行的搜索入口仍提示暂不支持。`presentation/cd_home_asset_cards.dart`（`3660fa20ba5db780`）第 162–180 行标题和预览只显示一行，第 353 行只取前三个标签，第 498–515 行文档卡没有独立预览。

搜索页需传 `keyword` 并读取 [`match` 的片段和高亮](content-assets.md#资产列表关键字搜索)。本次未运行或修改 App。

## 三方平台统一管理（2026-12-29）

只读核对 App `535fcb2` 的 `cd_content_asset_repository.dart` 和 `cd_remote_asset_page.dart`。客户端仍使用链接导入和原文地址，供应商选择、采集计划和统计仅在服务端与管理后台生效。本次没有修改 App，也未改变原文入口的客户端接入状态。

## 原文访问供应商（2026-12-29）

只读复核 App `535fcb2`。相对 `lib/features/home/` 的 `data/cd_content_asset_repository.dart:25,1145`（SHA-256 前 16 位 `40932289ac5989b3`）仍使用 `/api/v1/link-extractions` 和 `linkContent.sourceUrl`，`presentation/cd_remote_asset_page.dart:594`（`9227d90dbd418327`）仍直接取来源地址。供应商选择留在服务端。新原文入口仍待客户端接入。

## 指定号码验证码（2026-12-29）

只读复核 App `535fcb2` 的 `lib/features/auth/data/cd_http_auth_repository.dart`（SHA-256 前 16 位 `4ec571e9fc41c39e`）。第 53–61 行解析票据与倒计时，第 78–88 行校验六位码并提交手机号、验证码及票据。客户端无需识别指定账号。未修改或运行 App。

## 登录验证码重发（2026-12-29）

只读核对 App `535fcb2`，认证目录无本地改动。以下路径相对 `lib/features/auth/`。按 SHA-256 前 16 位记录文件版本。

- `data/cd_http_auth_repository.dart`（`4ec571e9fc41c39e`）第 53–61 行读取 `smsRequestId` 和非负 `cooldownSeconds`，第 87–88 行提交登录票据和六位码，第 347 行读取 `Retry-After`。
- `presentation/cd_login_page.dart`（`e50144cd23c9d776`）第 169–203 行在发送成功后替换票据并启动倒计时，收到限流时采用响应头秒数，缺失时回退到 60。第 131–143 行修改手机号会清除本地倒计时，服务端仍校验冷却。未修改或运行 App。

## 统一原文入口（2026-12-28）

只读核对 App `535fcb2`，下列路径相对 `lib/`，括号内为 SHA-256 前 16 位。`features/home/data/cd_content_asset_repository.dart:1145`（`40932289ac5989b3`）读取原文地址。`features/home/presentation/cd_remote_asset_page.dart:594`（`9227d90dbd418327`）优先取详情中的 `sourceUrl`。`core/platform/cd_web_view.dart:155`（`1e90d528686e4cb9`）直接加载 URL，未显式附加鉴权头。后续由点击动作先访问[登录态原文入口](acceptance/external-links.md#接入方式)，再用 WebView 打开核验后的目标。客户端不需要识别失效原因。

## 链接供应商切换（2026-12-28）

只读核对 App `535fcb2`，工作树干净。`lib/features/home/presentation/cd_paste_asset_link_sheet.dart`（SHA-256 前 16 位 `e2c32d32dfa62e2f`）提取链接，`lib/features/home/data/cd_content_asset_repository.dart`（`40932289ac5989b3`）提交并轮询 `/api/v1/link-extractions`。供应商与续查凭证留在服务端。App 仍按两分钟轮询上限处理，长视频可能在客户端停止轮询后才完成。

## 外部世界检索切片（2026-12-26）

只读核对 App 快照 `2644634d`。`lib/features/home/data/cd_external_world_repository.dart` 第 165、245 行通过 `/api/v1/news/` 读取信息流和领域文章。切片在服务端建索引时生成，客户端接口沿用现有契约。[重建与验收](acceptance/external-world.md#外部世界统一切片与重建)

## App 高频读取（2026-12-26）

只读核对本地 App `be62372`，下列路径相对 `lib/`，括号内为文件 SHA-256 前 16 位。

- `features/chat/presentation/cd_huahuo_chat_asset_picker.dart:72–74`（`550a44da4180ad0c`）向 `features/home/data/cd_content_asset_repository.dart:49`（`eca419d2a320c3fc`）的资产列表传入 `name`。
- `features/chat/data/cd_huahuo_chat_agents.dart:59`（`b44223b6e799b663`）读取 `agent_info`。`core/config/cd_app_config.dart:51,136`（`e91078856880634c`）读取 `androidAppUpdate` 和公共配置全集。
- `features/auth/data/cd_user_profile_repository.dart:42`（`7a3391746e7e2e20`）读取个人资料。`features/cd_record_card/data/cd_recorder_bindings_repository.dart:8`（`08832ae5511b5fa2`）读取录音卡绑定。

另核对排查时的 App 快照 `2644634d`，`features/chat/data/cd_chat_tags.dart:9`（`8d96610f82727a28`）读取 `ai_chat_tag`。`features/home/data/cd_external_world_repository.dart:165,178–179`（`7cd62feb008004f5`）读取资讯领域。沿用现有接口。[服务端读取与验证](acceptance/app-read-performance.md)

## P08 会话列表读取

只读核对 App `be62372` 的 `CDHuahuoChatApi.threads` 和历史页 `_loadSessions`，本次 Server 调整沿用原接口。[请求字段与隔离验收](acceptance/chat-history-management.md#2026-12-26-会话列表读取)

## P11 领域精选

App 基线 535fcb2 只读核对。客户端可从 recommendedDomains 的 children 筛选 display.featured 为 true 的二级主题。未修改 App。[精选领域](acceptance/news-feed.md#精选领域)

## P11 系统标签图片与字体颜色

按用户提供的领域标签及外部世界截图补充独立图标和字体颜色。未改 App，未做客户端联调。[维护与验证](acceptance/system-tags.md#大小背景图)

## P11 二级主题关注和两日资讯推荐

领域页按用户提供的「领域标签」和「旅行探索」截图设计，未接入 App。只读核对 App `535fcb2`，工作区干净。`lib/features/home/presentation/cd_home_recommendations.dart` 使用 `cdRecommendationSamples`。同功能的 `data/cd_recommendation.dart` 和 `data/cd_recommendation_samples.dart` 仍为样例模型和数据。三份文件 SHA-256 前 16 位依次为 `016e9177f7dc911c`、`f3e91b03a0a3dc14`、`b109eb08ab0bc2fb`。未改 App，尚未联调。[接口与验证](acceptance/news-feed.md)

## P11 外部世界采集 P0

只读复核 App `535fcb2`，工作树干净。下节记录的首页文件及哈希未变，第 79 行仍为「今日推送」。本轮调整后台计划同步、采集 Worker 与索引写入，客户端请求和响应均未变。[对照测试](acceptance/external-world-collection-p0.md)

## P11 按二级主题采集

只读核对 App `535fcb2`，工作树干净。`lib/features/home/presentation/cd_home_page.dart` 第 79 行的「今日推送」不管理后台采集配置。文件 SHA-256 为 `1ba1c32ebccaa83b86e803508658f6ace3b5b6f154b0cc83938afe3ced8ee639`。未修改 App。[验收记录](acceptance/external-world.md#二级采集与三级打标验收)

## 后台用户列表录音卡 SN

只读核对 App `535fcb2` 的录音卡配对与绑定请求，确认 `deviceId` 对应 SN。[源码和哈希](acceptance/admin-users.md#录音卡-sn2026-12-23)

## 腾讯云实时语音识别参照（2026-12-23）

用户确认使用实时 SDK。本机 App `535fcb20` 的听写入口仍为 `speech_to_text`，未发现腾讯云代码；此次只读并记录文件哈希，未修改 App，不宣称真机接通。[参照与新接口](acceptance/tencent-realtime-speech.md#源码参照与调用链)

## 聊天回复沉淀

本地 App 缺少聊天实现，已只读核对远端 `13333cd3`。保存按钮需要传递 HuoX 的 `chatSource`，历史按钮读取 `assetSave`。[App 调用与源码](acceptance/chat-history-management.md#app-接入)

## P11 公共检索 P6（2026-12-22）

只读核对 App `535fcb2`，工作树干净。`lib/core/network/cd_api_client.dart` 的 Git 文件哈希为 `d8bea18a7f06c0ddcf98dc19d3bbf0abfd7e28c0`，`lib/` 未发现 `world/search`、`world/citations`、`sag2` 调用。P6 服务证书只用于内部进程，App 无需持有证书，现有客户端鉴权与接口不变。

## P11 公共检索 P5（2026-12-22）

只读复核 App `535fcb2`，工作树干净。`lib/` 未发现 `world/search`、`world/citations` 或 `sag2` 调用。离线评测与隔离并发测试不涉及客户端入口及契约。

## P11 公共检索 P4（2026-12-22）

只读复核 App `535fcb2`，工作树干净。`lib/` 中未发现 `world/search`、`world/citations` 或 `sag2` 调用。此次只改服务端内部检索，App 无变化。

## P11 公共检索 P3（2026-12-22）

再次只读核对 App `535fcb2`，工作树干净。`lib/core/network/cd_api_client.dart` 限制见下方 P0–P2 记录，`lib/` 未发现 `world/search`、`world/citations` 或 `sag2` 的调用。P3 只变更受控内部检索服务，未改 App。

## P11 公共检索 P0–P2（2026-12-22）

只读复查 App `535fcb2`，工作树干净。`lib/core/network/cd_api_client.dart` 第 422、453 行限制客户端路径为 `/api/v1/`，SHA-256 为 `2d62cdaf3416d70033486b93bc1f234447c811ae1c268462eec6a5ad31addfa8`。在 `lib/` 未发现 `/internal/v1/world` 调用。本期只在服务端提供内部能力，未修改 App 或公开接口。[验收记录](acceptance/external-world-retrieval.md)

## P11 外部世界数据层

2026-12-22 只读复核 App `535fcb2`，工作树干净。下表的 `cd_content_asset_repository.dart` 第 1192–1220 行读取 `parts[].contentMarkdown`。`lib/features/home/presentation/cd_remote_asset_page.dart` 第 640–647 行展示正文，文件 SHA-256 为 `9227d90dbd4183271163fb6f6b4a7b833e472636464f148bb175fec33bf9e49c`。公共切片器只在服务端运行，客户端仍读取重建后的正文。本次未运行或修改 App。

2026-12-21 再次核对下列三个文件及当前 App 工作树。此次仅变更管理端采集配置与服务端供应商适配，客户端及个人链接导入没有新增配置项。

只读复核同级 App `535fcb20f09942b7fc6d4d5c718d602d5e1e4ba3`，开始和结束时工作树均干净。下列文件摘要保持一致。在 lib 中检索 `external-world`、`world-collect`、`collection-config` 和 `world.process` 均无匹配。本轮后台主题搜索、音轨转写和索引入库在 Server 内执行，个人资产与个人链接导入仍走原有入口。

| App 相对路径 | 实际参照 | SHA-256 |
| --- | --- | --- |
## 资产来源和列表筛选（2026-12-21）

只读核对 App `535fcb2` 的 `lib/features/home/data/cd_content_asset_repository.dart` 第 525–597 和 1053–1098 行。现有创建请求可能省略来源，录音、导入使用 `recording`、`import`。客户端切换时按[入口表](content-assets.md#创建资产时提交来源)提交来源。列表当前只传类型集合，增加来源筛选时读取 `sourceKinds[].kind` 数组判断可选组合。未修改或运行 App。

## 外部世界管理后台（2026-12-21）

只读核对 App 提交 `535fcb20` 的 `lib/features/home/data/cd_content_asset_repository.dart`，`accountTags` 继续访问 `/api/v1/asset-tags`。App 的 lib 目录未调用本次新增的两个管理端路径。 [验收说明](acceptance/system-tags.md)

## 声纹匹配结算与音频详情（2026-12-18）

只读核对本地 App `9788b977822bdb7d0fca5346e097a1f1b8a540a3`，工作树有聊天页面和相关测试的并行修改。

| 文件 | 当前行为 | SHA-256 |
| --- | --- | --- |
| `lib/features/home/data/cd_content_asset_repository.dart` | 解析资产列表与详情的 `contentStatus`、音频 `processing.stage`，以及可空的 `speakerName` 和 `speakerNumber`。 | `8f863aa4e3375100c9aab364017361802992c0116a4b96627085c2abb3b4db58` |
| `lib/features/home/presentation/cd_remote_asset_page.dart` | `_schedulePoll` 在 `generationStatus` 为 `processing` 时继续查询详情。当正文就绪且纲要独立处理时可显示逐字稿。 | `3c02612fb4af3addadd8625db0745b236d605a474a5f9ce9a5b3a6cc35be2838` |
| `lib/features/home/presentation/cd_import_analysis/cd_import_analysis_transcript.dart` | 优先显示 `speakerName`，无名称时显示发言人编号，无编号时显示未知发言人。 | `e6addb56aade829b6b3688dc70487a78a0057c48eaf29daf81e2acd9ff50e361` |

Server 保持匹配期间的 `processing` 和未发布逐字稿，结算后以原响应结构发布 `ready`。视频和录音卡继续使用现有 `transcribing` 阶段。实际 API 回归验证列表、详情、逐字稿和任务查询。本地 App 源码仅作只读参照，尚未执行真机联调。

## Jev 内部调用（2026-12-18）

只读复核本地 App `535fcb2`，工作区干净。`lib` 未发现 Jev 或 TypeSafe 直连调用。[内部路由](../src/modules/jev/internal-routes.ts)仅供受信调用方使用，无客户端接线变动。

## 后台任务一致性（2026-12-18）

本地 App `924b1fb` 工作区干净。核对实际消费者。

| 文件 | 当前行为 | SHA-256 |
| --- | --- | --- |
| `lib/features/home/data/cd_content_asset_repository.dart` | 解析 `cancel_requested` 为待完成状态，通过 `GET /api/v1/tasks/{taskId}` 查询，并按服务端动作重试。 | `54208ea892ffbb47235a51aa0e3374dc4cba56aed9113673cb591db79423` |
| `lib/features/device/data/cd_voiceprint_repository.dart` | 通过通用任务查询接口读取声纹状态，处理 `cancel_requested`。 | `60869d70827136861424d75e7d17596b1a2127fc4f8b36f13a208fc223be308e` |
| `lib/features/cd_record_card/data/cd_recorder_bindings_repository.dart` | 使用原绑定 ID 调用 DELETE，验证返回相同 ID 和 UTC 格式的 `unboundAt`。 | `618b0575322f1accd7828db13ed5591ce8ee084dbf9811dd5beabe5c9fcf5af9` |

服务器重复取消保持既有待完成状态，直到权威恢复路径确认取消。状态枚举、任务标识、响应字段及轮询方式兼容当前 App。绑定更新时间和解绑时间按已有数据库记录及当前数据库时间推进，仍返回 UTC 格式。详见[后台任务一致性验收](acceptance/queue-consistency-20261218.md)。

同步远端 Server 后，另只读核对 App 跟踪分支 `origin/main@964f5e3` 与 `origin/release/voiceprint-enrollment-quality@fe5544f`。主分支资产任务消费者 SHA-256 为 `cbd42870db83de442e963f6e1107a96ac98c344ec9fbc4ede1e597efef0db853`，继续处理 `cancel_requested` 和 `retryActions`。声纹发布分支仓库文件 SHA-256 为 `689f25522e7fd4f600fb79f0af27448a61136c672ead549f49ec0f16867143a3`，通过原任务查询接口识别细分质量错误及取消状态。本地 App 工作树仍为 `924b1fb`，保持干净。

## 声纹录入质量检测（2026-12-18）

核对 App `origin/main@3bf1a3d` 后，在 `release/voiceprint-enrollment-quality` 分支同步调整 `lib/features/device/presentation/cd_voiceprint_recording_page.dart` 与 `lib/features/device/data/cd_voiceprint_repository.dart`。录制仍通过共享上传服务获取 `resourceId`，新增和替换分别调用现有声纹录入接口。App 10 秒后允许结束，14 秒自动停止，再查询 `GET /api/v1/tasks/:taskId`，按后端录音错误码反馈重录原因。首次录入成功后经用户确认调用现有 `PATCH /api/v1/voiceprints/settings`，开关请求失败也保留已确认的录入结果。质量观测数据留在后端日志。[联调契约](acceptance/voiceprint-milvus.md#app-录入质量与提示2026-12-18)

## App 内容配置模板与首页轮播图（2026-12-16）

只读核对本地 App `535fcb2`，工作区干净。`lib/features/home/data/cd_home_banner_repository.dart` 的 SHA-256 为 `d7b4e8125796742bca4377f3650a1ac41491fa4d31d90469dc478ba4bef14350`。当前 App 的 `CDHomeBannerRepository.list` 仍请求已移除的 `GET /api/v1/home/banners`，从 `data.items` 解析数组。发布前需协调 App 改为登录后请求 `GET /api/v1/app-config/homeBanner`，从 `data.homeBanner` 读取，保留现有展示顺序与空列表处理。本次未修改 Flutter。

首页解析器要求 `img_url` 使用 HTTPS、标题非空且不超过 120 个字符，`type` 为 `h5` 或 `scheme`。测试后台预览的「联系客服」使用 `schema`，现有解析器会跳过该项。模板字段值按配置返回，联调时应统一 App 内跳转类型。公开配置的 [`keys` 筛选](contract-compatibility.md) 不返回登录后配置。

## 资产编辑与图片笔记轮播（2026-12-15）

只读核对本地 App `535fcb2`，工作区干净。下列文件位于 `lib/features/home/`。

| 文件 | 当前行为 | SHA-256 |
| --- | --- | --- |
| `data/cd_photo_asset_import.dart:47` | 导入 1 到 9 张已上传图片，用 `asset://` 拼出首版 Markdown。创建时可沿用此格式。 | `e812d653cae7afbb2f441b18ae5a983e72a8e4175bd52efdeabc0c413f5452bf` |
| `data/cd_content_asset_repository.dart:1160,1217,1245` | 详情仍读取分栏，处理图片时混用了原件和内嵌图的 ID。 | `40932289ac5989b3bc46cc9d2a79938e151930e2dc109b37929d97b3ba70f481` |
| `presentation/cd_remote_asset_page.dart:206-225` | 轮播优先使用从 Markdown 提取的图片，正文插图可能替换轮播。 | `9227d90dbd4183271163fb6f6b4a7b833e472636464f148bb175fec33bf9e49c` |

App 需按返回顺序用详情 `data.content.resources` 中的 `usage=original` 图片展示轮播，正文按 `data.content.text` 完整渲染，包括其中的图片及对应解读。保留原图时两个位置都能看到该图。用户在正文删除图片后，轮播仍按资源数组展示。勿从正文提取轮播或用轮播补图。正文与纲要编辑器均不提供新增图片入口，已有图片可保留或删除。本地 App 的 `cd_content_asset_repository.dart` 尚未接入正文和纲要保存。两栏统一调用 `PATCH /api/v1/content-assets/{contentAssetId}`，按需传 `parts.raw` 和 `parts.outline`，携带最新资产 `etag` 作为 `If-Match` 及本次操作的 `X-Idempotency-Key`。音频单段校对用 `data.content.transcription.segments[].revision`。校对成功后更新本地 `etag` 和 `rawPartRevisionId`。[编辑契约](content-assets.md#编辑正文与纲要) · [音频校对](content-assets.md#录音转写详情与单段保存)

## 资产详情独立加载（2026-12-14）

只读核对本地 App `535fcb2`，工作区干净。`cd_content_asset_repository.dart` 的详情解析从分栏读取正文和原文修订，`cd_remote_asset_page.dart` 通过 `contentStatus` 控制结果展示。切换后应从详情 `content` 展示正文，取 `rawPartRevisionId` 作为纲要输入版本。Tab 只读 `part` 和 `title`。分别请求 `/parts/outline` 和 `/parts/germination`，局部处理各自的生成状态。App 需同步适配，尚未真机联调。[分栏契约](content-assets.md#详情页按分栏加载)

## 直接上传纯图片（2026-12-14）

只读核对本地 App `535fcb2`。图片入口按选择顺序上传并创建 `assetKind=image` 资产，`parts.raw` 仅含已上传图片。仓库按 `parts` 读取详情，图片写回完成后无需等待自动纲要。没有修改或运行 App。文件均位于 `lib/features/home/data/`。

| 文件 | SHA-256 |
| --- | --- |
| cd_photo_asset_import.dart | `e812d653cae7afbb2f441b18ae5a983e72a8e4175bd52efdeabc0c413f5452bf` |
| cd_content_asset_repository.dart | `40932289ac5989b3bc46cc9d2a79938e151930e2dc109b37929d97b3ba70f481` |

## 录音卡历史超时重试（2026-12-14）

只读核对本地 App `main@535fcb2`，工作区干净。录音处理仓库已按 `allowedActions` 解析 `canRetry`，重试调用 [processing-runs](https://app.apifox.com/project/8965877/apis/api-542192147) 并传 `action=retry`。该版本的详情失败页只显示提示，未发现直接调用此方法的入口。未修改 App，未确认 TestFlight 版本的按钮行为。Apifox 项目 8965877 的 main 分支已更新原接口说明并回读，参数、响应及鉴权不变。

| 已核对的 App 文件 | SHA-256 |
| --- | --- |
| `lib/features/home/data/cd_content_asset_repository.dart` | `40932289ac5989b3bc46cc9d2a79938e151930e2dc109b37929d97b3ba70f481` |
| `lib/features/home/presentation/cd_remote_asset_page.dart` | `9227d90dbd4183271163fb6f6b4a7b833e472636464f148bb175fec33bf9e49c` |

## 会员赠送和状态（2026-12-11）

本地 App `main@535fcb2` 未找到两个会员接口的调用。另只读核对远端 App 的 `lib/features/membership/data/cd_membership_repository.dart`（Git blob `368ed298a1a0b8a1e4c784506ece442e3c2c1e6f`），兑换仍只提交 `redemptionCode`，并解析 `grantId`、`levelCode`、`startsAt`、`expiresAt`。未找到当前 App 对独立状态查询的解析，尚未做真机验证。旧版依赖积分字段的查询契约变更见 [会员接口](acceptance/recorder-membership-redemption.md)。

## 基础定位（2026-12-11）

Markdown 适配时再次核对本地 App `main@535fcb2`，工作区干净。`lib/features/home/data/cd_content_asset_repository.dart` 读取的是资产正文 `contentMarkdown`。基础定位的 `data.report.markdown` 为独立字段，未找到该报告的客户端解析，尚未真机验证。

只读核对 App `main@535fcb2`。登录仓库提供账号会话，自由创作页的 `_listen` 已支持听写。当前 `lib` 未找到基础定位 API 调用。按[新契约](acceptance/basic-positioning.md)，App 一次取回两套题目，按用户选择展示，在内存中收集文字并整卷提交。退出后不续答。本次未修改 App。

| 已核对的 App 文件 | SHA-256 |
| --- | --- |
| `lib/features/auth/data/cd_http_auth_repository.dart` | `4ec571e9fc41c39e155ade6fb06b908d8176799079a2d11547ef18cba33b0796` |
| `lib/features/inspiration/presentation/cd_free_writing_page.dart` | `a114284e5277a02422add58c2cfff54d325a99525ad19888bed63f7e0126ea74` |

## App 声纹管理（2026-12-11）

只读核对 App `main@535fcb2`。`lib` 尚无声纹管理接口调用。现有上传流程在 `cd_upload_service.dart` 申请上传凭据并确认上传完成。声纹样本应单独上传，拿到 `resourceId` 后直接提交[声纹录入任务](acceptance/voiceprint-milvus.md)，跳过普通录音资产创建。

| 已核对的 App 文件 | SHA-256 |
| --- | --- |
| `lib/core/uploads/cd_upload_service.dart` | `f2d9972b27b266b62c1bffd974d3d3e798ec1efc163406f30653e09a98713a99` |
| `lib/features/home/data/cd_audio_entry_upload.dart` | `de3dbce33e954894ebd9a38cae255165a68e9b22ba8c9ac10f47ff8f4583d484` |

## 录音卡购机会员兑换（2026-12-10）

2026-12-12 只读复核 App `535fcb2`。录音卡列表仍由 `CDRecorderBindingsRepository` 所在模块读取，当前 Dart 源码尚未消费新增的弹窗字段。客户端可从 [GET 用户资料](https://app.apifox.com/project/8965877/apis/api-532920384) 读取 `data.profile.shouldShowRecorderRedemptionPrompt`。

只读基线为 App `main@535fcb2`。绑卡接口沿用 `deviceId`、蓝牙 `bindingCode`、`transferMode` 和幂等键。当前 Dart 绑定响应解析不读取 `membershipRedemptionEligible`。当前 App 源码尚未调用兑换接口，接入时使用独立的手动输入入口，登录用户提交 `redemptionCode` 即可。 [后端契约与验收](acceptance/recorder-membership-redemption.md)

| 已核对的 App 文件 | SHA-256 |
| --- | --- |
| `lib/features/cd_record_card/data/cd_recorder_bindings_repository.dart` | `b7a337ddf6b128c79212957829ac4d6f98351275780ec73f631fe2f35a6b6f18` |
| `lib/features/cd_record_card/cd_account_recorder_pairing_flow.dart` | `48989c1538e7d6afac06ac3bc3200dc4b0a51f042bc2131c3255cf90d59bf617` |
| `lib/features/home/presentation/cd_home_page.dart` | `1ba1c32ebccaa83b86e803508658f6ace3b5b6f154b0cc83938afe3ced8ee639` |

## 音视频转写发言人改名（2026-12-09）

只读核对 App `main` 提交 `535fcb2`，检出时工作区干净。`lib/features/home/data/cd_content_asset_repository.dart` 的 `detail` 和 `_readDetail` 使用现有详情接口并读取顶层 `etag`，音频正文仍来自 `parts`。SHA-256 为 `40932289ac5989b3bc46cc9d2a79938e151930e2dc109b37929d97b3ba70f481`。

`lib/features/home/presentation/cd_remote_asset_page.dart` 将音频原文组装为一个 `CDImportAnalysisSegment`。SHA-256 为 `9227d90dbd4183271163fb6f6b4a7b833e472636464f148bb175fec33bf9e49c`。发言人改名接线以 App 团队的改造请求为依据。本地后端 HTTP 验收使用测试数据。 [App 对接请求](https://r1mn4zjib7v.feishu.cn/wiki/VSB1wYI3niGnZekW0F7cazEEnsh) · [资产转写契约](content-assets.md#录音转写详情与单段保存)

## 音频资产详情说话人标识（2026-12-09）

只读核对 App 提交 `535fcb2`。`CDContentAssetRepository.detail` 请求 `GET /api/v1/content-assets/{contentAssetId}`，`_readDetail` 从 `parts` 读取音频正文。`cd_remote_asset_page.dart` 当前将音频正文组装为单段展示。服务端在 `data.content.transcription.segments` 中提供各段 `speakerId`，可供客户端接入分段展示时读取。 [资产详情契约](content-assets.md#录音转写详情与单段保存)

## App 展示配置（2026-12-07）

只读核对 App 的 `main` 提交 `535fcb20f09942b7fc6d4d5c718d602d5e1e4ba3`。登录页的“联系客服”按钮调用 `openAuthSupport`。该函数读取构建时传入的微信链接、微信号、内置邮箱和包内二维码。当前 App 尚未调用 `GET /api/v1/app-config`。客户端接入时可读取运营为该入口约定的键，并在配置缺失或请求失败时沿用本机展示。 [接口契约](contract-compatibility.md#app-展示配置2026-12-07)

| App 文件 | SHA-256 |
| --- | --- |
| `lib/features/auth/presentation/cd_login_page.dart` | `e50144cd23c9d77614b880f09987041af5c5a6b8fb46d548623205638ad4778e` |
| `lib/features/auth/presentation/cd_auth_resources.dart` | `6931a2cc6e1555da4bdd303836937f8e75fbd5fcbd6596edb4c25bae5ed442bb` |

## App 换机提示与登录设备标识（2026-12-07）

只读核对 App 提交 `535fcb2`。登录仓库的 `verifyCode` 向 `POST /api/v1/auth/login` 提交 `clientType: app` 和本机保存的 `clientId`。`_getClientId` 在没有可用安装标识时生成新值。当前 App 的 `CDApiClient` 在业务请求收到 401 后尝试刷新。换机提示需要在该重试分支之前读取 `WWW-Authenticate` 的 Bearer `reason` 参数，并在刷新失败时处理相同原因。当前客户端未接入这个提示。下表为本次只读核对的源文件。

| App 文件 | SHA-256 |
| --- | --- |
| `lib/core/network/cd_api_client.dart` | `2d62cdaf3416d70033486b93bc1f234447c811ae1c268462eec6a5ad31addfa8` |
| `lib/features/auth/data/cd_http_auth_repository.dart` | `4ec571e9fc41c39e155ade6fb06b908d8176799079a2d11547ef18cba33b0796` |
| `lib/features/auth/presentation/cd_login_page.dart` | `e50144cd23c9d77614b880f09987041af5c5a6b8fb46d548623205638ad4778e` |

## 文档 ACK 按需算力只读核对（2026-12-02）

核对 App 本机提交 `4558c1e60987e8b3fd714831368d624e0eb44462`。`lib/features/home/data/cd_content_asset_repository.dart` 的 `createFile` 通过 `_create` 向 `/api/v1/content-assets` 提交原文件 Resource，并解析资产的 `contentStatus`。文档算力准备由 Server Worker 完成，管理端节点池状态使用独立 Admin 接口。 [解析算力手册](runbooks/document-parser-machine.md#ack-cpu-按任务申请和回收)

## ASR 管理状态只读核对（2026-12-02）

核对 App 提交 `4558c1e60987e8b3fd714831368d624e0eb44462` 的本机工作区，已有用户改动。`lib/features/home/data/cd_content_asset_repository.dart` 的 `createAudio` 和 `_create` 通过 `POST /api/v1/content-assets` 提交原始音频 Resource，列表和详情解析 `contentStatus`。文件 SHA-256 为 `1804680f6071296a5007d6494557d7db1469236818a6a558d00c4a331c308ebd`。节点池观测由内部 Admin API 提供，App 继续通过资产状态读取转写进度。 [管理后台状态](runbooks/funasr-compute.md#管理后台的-asr-状态)

## FunASR ACK CPU 按任务启停只读核对（2026-11-30）

App HEAD 为 `fe6a02c12794029dba620ab7ffd85b1f464e4de8`，工作区干净。`lib/features/inspiration/data/inspiration_store.dart` 仍把录音落为本地 `recording.m4a`，文件 SHA-256 为 `f30eafb32c6ea6ac6c2472688cd67274fe1f88ce2d51b77e89c10875d2ed5065`。该 checkout 尚未接入云端 ASR 任务查询。

Server 继续使用现有资产创建、详情和任务查询接口。通过隔离集成测试核对原始 `resourceId` 关联、`queued` 任务查询和 `contentStatus` 写回。CPU 节点池启动、并发准入和结果确认由 Worker 处理。 [算力运行手册](runbooks/funasr-compute.md#测试环境-ack-cpu-按任务启停)

SenseVoiceSmall CPU 2.0 工作流沿用同一套客户端请求和状态。现有 App checkout 未读取 Pod 容量或调用 FunASR，动态配额、提交重放和一次回调后的查询兜底由 Server 处理。

## 首页轮播图（2026-11-30）

只读核对同级 App 提交 `3f7b663`。首页的 `lib/features/home/presentation/cd_home_page.dart` 已调用独白路由。`lib/navigation/cd_app_scheme_router.dart` 注册 `dubai`，`lib/core/routing/cd_scheme_router.dart` 解析单值查询参数并传给目标页。独白页目前接收参数，尚未用 `title`、`subtitle` 绘制文案。首页轮播组件、列表拉取和 H5 点击交互由客户端接入。 [客户端接口](contract-compatibility.md#首页轮播图2026-11-30)

## v0.2.0 录音卡（2026-11-27）

本轮只读核对 App 提交 `3f7b663`。`lib/features/home/data/cd_content_asset_repository.dart` 以 `recording` 创建普通录音，`pigeons/cd_recording/cd_external_recording_api.dart` 定义本地音频拼接。录音卡云端入库另用专属接口。本次只读核对的 App 代码尚未调用录音卡绑定状态路由，添加设备前的蓝牙判断待 App 接入。该工作树的 `lib` 中也未发现旧批量路由的引用，通用上传实际使用 `lib/core/uploads/cd_upload_service.dart` 的文件名、MIME 和大小。录音卡三个接口改为传 `deviceId`，本地文件匹配和解绑清理队列待 App 联调。 [接口与验收记录](acceptance/recorder-v020.md)

## 创作页链接导入（2026-11-27）

已核对 App 的 CDContentAssetRepository.importLink，目前仍直接读取同步返回的资产 ID 和标题。后端原 POST 已改为 202，客户端需按 taskId 查询结果。 [验收记录](acceptance/link-extraction.md)

## FunASR 录音转写只读核对（2026-11-25）

核对 App 提交 `fe6a02c12794029dba620ab7ffd85b1f464e4de8`，工作区干净。App 在 `lib/features/inspiration/presentation/record_inspiration_sheet.dart` 向本地灵感存储交付 `audioPath`，`lib/features/inspiration/data/inspiration_store.dart` 将 M4A 文件复制到本地目录。共享上传组件可从上传完成响应读取 `resourceId`，当前 App 源码尚未将该录音传入 Server 的资产创建接口，也未订阅服务端转写状态。文字听写继续由 `InspirationDictation` 使用系统 `SpeechToText`。

Server 复用现有 `POST /api/v1/content-assets`。启用转写时，当前正文为空、类型为 `audio` 且恰有一份已上传的原始音频 Resource 的新资产进入 `processing`。App 后续接入可以沿用列表和详情已有的 `contentStatus` 观察 `processing`、`ready` 或 `failed`。本轮覆盖后端资产流程。 [资产状态](content-assets.md#资产内容状态)

| App 相对路径 | SHA-256 |
| --- | --- |
| `lib/features/inspiration/presentation/record_inspiration_sheet.dart` | `5f35bfd0ee80338ce8099a6e9db95d446878f9fdb88183386b2183228ac59fd7` |
| `lib/features/inspiration/data/inspiration_store.dart` | `f30eafb32c6ea6ac6c2472688cd67274fe1f88ce2d51b77e89c10875d2ed5065` |
| `lib/core/uploads/upload_service.dart` | `9bf8313e16ace50c736dc55f5e070ac3222fec33595c714af74e15f8c29dd704` |
| `lib/core/platform/inspiration_media.dart` | `64d38aef5ffa11b41ea0bdf1a217ff908a31e3791ad546c731f9aecd28f2b252` |

## FunASR 算力适配器只读核对（2026-11-25）

核对 App 提交 `fe6a02c12794029dba620ab7ffd85b1f464e4de8`，工作区干净。`lib/core/platform/inspiration_media.dart` 的 `InspirationDictation` 仍直接调用系统 `SpeechToText`，该文件 SHA-256 为 `64d38aef5ffa11b41ea0bdf1a217ff908a31e3791ad546c731f9aecd28f2b252`。本轮底层算力改动尚无 App 调用入口，现有公开 HTTP 契约继续适用。

## 播放链接字节数契约核对（2026-11-19）

只读核对 App 提交 `fe6a02c12794029dba620ab7ffd85b1f464e4de8`，工作区干净。共享上传客户端 `lib/core/uploads/upload_service.dart` 的 `UploadedResource._parse` 从上传完成响应的 `data.resource` 读取正整数 `sizeBytes`，`_finish` 与本地文件大小核对。该文件 SHA-256 为 `9bf8313e16ace50c736dc55f5e070ac3222fec33595c714af74e15f8c29dd704`。本次在 Server 的播放链接响应中使用相同的字段名和单位，当前 App 的 `lib` 和 `test` 未发现该播放地址的调用。验收范围为 Server 本地 HTTP 契约。

## 资产与上传契约核对（2026-11-19）

只读核对 Flutter 提交 `fe6a02c12794029dba620ab7ffd85b1f464e4de8`。自由创作通过 `lib/features/inspiration/data/inspiration_store.dart` 本地保存。`lib/core/uploads/upload_service.dart` 调用 `/api/v1/media/upload-token` 与 `/api/v1/media/uploads/{uploadId}/complete`，使用 `resourceId` 标识原文件。Server 的资产路由和两个独立导入入口尚无对应的 Dart 调用。 [现行资产契约](contract-compatibility.md)

2026-11-24 复核同一 App 提交。`lib/features/home/presentation/home_asset_cards.dart` 和 `home_page.dart` 根据本地记录的正文、链接、图片、音频及文件选择列表和详情展示。Server 的资产列表和详情现提供 `assetKind` 供后续接线。 [资产读取契约](contract-compatibility.md#p06-个人资产文件夹检索与图谱)

同一提交中，`lib/features/inspiration/presentation/free_writing_page.dart` 维护未保存的编辑状态，`lib/features/inspiration/data/inspiration_store.dart` 将已保存内容写入本地 SQLite。App 还未消费 Server 资产列表、详情或标签接口。本轮的 `contentStatus` 按 Server 已保存的资产原文计算，暂未接入 App。 [资产内容状态](content-assets.md#资产内容状态)

原始音频附件核对沿用同一提交。`lib/core/uploads/upload_service.dart` 的 `_finish` 从完成响应的 `data.resource` 解析 `UploadedResource.resourceId`。该 ID 可直接用于 Server 的 `resourceRefs[].resourceId`。 [原始音频附件](content-assets.md#原始音频附件)

## 历史记录 · 0019 内容归属和文件夹关系（2026-11-19）

只读核对 Flutter 提交 `fe6a02c12794029dba620ab7ffd85b1f464e4de8`。自由创作通过 `lib/features/inspiration/data/inspiration_store.dart` 保存到本地，共享上传走 `lib/core/uploads/`。当前共享 Dart 源码没有笔记工作区或文件夹路由的调用。Server 本期把账号归属和组织关联分开，原路由从关系表读取工作区和文件夹信息，App 接线按后续产品契约确认。

## Bearer 会话缓存参照（2026-11-19）

只读核对 App 提交 `fe6a02c12794029dba620ab7ffd85b1f464e4de8`。App 在 `lib/core/network/api_client.dart` 发出 `Authorization: Bearer <accessToken>`，在 `lib/features/auth/data/http_auth_repository.dart` 调用原 `POST /api/v1/auth/refresh` 并读取轮换后的令牌。共享缓存只改变服务端鉴权路径，App 请求、响应和刷新协议沿用现有契约。[鉴权契约](runbooks/gateway-auth.md)

## 用户资源与当前笔记参照（2026-11-17）

沿用本轮只读核对的 App 提交 `bf23c1b14d847de5561c1ba66bd4192dc308b356`；`lib` 未发现上传 HTTP、contentMd5/uploadRequired 或 Note 历史正文的消费者。当前改动只在 Server：资源只按用户归属、同一资源 ID 多处引用及计数、零引用自动硬删除、Note 只存当前正文；旧 part 修订入参不再接受。按用户最终要求不做内容去重，客户端不计算 MD5/SHA；接线时以幂等键重试同次上传、用 resourceId 复用文件，按 uploadRequired 决定是否直传，并用 If-Match 编辑当前 Note，不将修订 ID 当历史正文查询键。本轮不写 App、不运行 Flutter，不宣称移动端上传已联调。参见[当前协议与验证](acceptance/user-resources-and-current-notes.md)。

## 内部 HTTP 协定参照（2026-11-17）

只读复核真实App提交bf23c1b14d847de5561c1ba66bd4192dc308b356，api_endpoints.dart定义Server/Agent公开Base URL，未发现内部路径或可信身份头消费者；其SHA256仍为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1，http_auth_repository.dart仍为d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5。本轮仅修改Server内部注册与出站封装；不写App，不读取/修改其他Agent项目，不宣称双方联调。见[协定](runbooks/internal-services.md)。

## 通用上传解耦参照（2026-11-17）

本轮只读核对真实 App，HEAD 为 `bf23c1b14d847de5561c1ba66bd4192dc308b356`，开始和核对后工作树均干净。当前 `lib` 未发现 `upload-token`、`media/uploads`、`sourceScene`、`durationSeconds` 或 `resourceId` 的上传 HTTP 消费实现。`core/platform/inspiration_files.dart` 仅负责本地选取/分享文件；`features/home/presentation/upload_more_menu.dart` 仅为菜单，不能作为云上传已接线的证据。

后端通用上传不再接收场景、音视频时长或数字分身参数，只负责文件授权、校验和用户归属；工作区属于后续业务上下文。上传后的业务由其他 API 主动引用 `resourceId`。客户端预期通过一个上传组件封装申请、OSS 直传和完成确认；此次未修改 App、未运行 Flutter，也未验证移动端上传进度或断网恢复。现有 `api_endpoints.dart` 仍分别声明 Server/Agent 地址，不代表已经实现统一上传组件。

本轮实际读取文件及 SHA-256：

| App 相对路径 | SHA-256 |
| --- | --- |
| `lib/core/network/api_endpoints.dart` | `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1` |
| `lib/features/auth/data/http_auth_repository.dart` | `d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5` |
| `lib/core/platform/inspiration_files.dart` | `4b561ec23ed5fda54f0983fdff5e4b438ee6ffa48c24d07402fbf704fde9b597` |
| `lib/features/home/presentation/upload_more_menu.dart` | `7dc8de27c1bc96b6e98b90c74059c3b5f6e58c8180a92f297ec95e116cbe9e93` |

## OSS 直传直读参照（2026-11-17）

只读检索真实 `../huahuo-ai/lib` 未发现 upload-token、media/uploads、media/resources、extractionUrl/downloadUrl、contentMarkdown/KBIMAGE 的当前 HTTP 消费实现。本轮仅修改后端签名 URL/元信息确认/下载 JSON 契约，未写 App、运行 Flutter 或宣称移动端联调。后端证据见[OSS 验收](acceptance/oss-direct-access.md)。

## KBIMAGE 与可编辑 Markdown 参照（2026-11-17）

只读检索真实 `../huahuo-ai/lib`，未发现 KBIMAGE/contentMarkdown/displayMarkdown/imageLinks 的消费者；`features/inspiration/presentation/inspiration_image_embed.dart:34` 仍为 FileImage，`features/auth/presentation/auth_resources.dart:240` 是法律文本 Markdown，不属于本次 Note 编辑协议。前者 SHA256 为 `3b23860d989bf7f9729e092d25d98ef95281492994c4359d590a61c8f7cd3296`，后者为 `4f52a825e6fb3fd9909420eae173f39fce5662b3f6f3da66386ad652987b8fc2`。本轮只完成后端单正文标准 Markdown、过期图片地址识别及 KBIMAGE 无损往返；未修改/构建 App，不能宣称移动端编辑器联调完成。见[后端验收](acceptance/kbimage-unification.md)。

## 任务基础机制参照（2026-11-17）

本轮仅加强Server内部调度、终态事务与租约保护，公开请求/响应及队列载荷不变，扣费扩展按用户要求暂缓。沿用同轮只读App基准bf23c1b14d847de5561c1ba66bd4192dc308b356，两份认证/地址参照文件哈希未变；未写App或运行Flutter。历史后端模块交接不作为移动端验收，见[边界](acceptance/task-reservation-recovery.md)。

## traceId贯通参照（2026-11-17）

只读核对api_endpoints.dart与http_auth_repository.dart，SHA256仍分别为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1、d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5。本轮仅补后台trace上下文与任务持久关联，不改App或运行Flutter；已有响应Envelope保持，见[验收](acceptance/trace-id.md)。

## 发布策略契约（2026-11-17）

本次只增加发布顺序/幂等及services按角色更新约束；App路由与业务响应Schema不变，固定云命令仍只接收SHA、返回原终态协议。私密成功记录新增逐角色镜像身份，不暴露到App。只读复核api_endpoints.dart、http_auth_repository.dart，文件SHA256仍分别为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1和d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5；未写App或运行Flutter。详见[发布保护验收](acceptance/release-order-and-services.md)。

## 任务预留恢复参照（2026-11-17）

只读核对当前App提交bf23c1b14d847de5561c1ba66bd4192dc308b356及干净工作树，lib未找到通用Task接口消费者；两份认证/地址参照文件哈希与上次一致。此轮仅改任务终态与预留事务，不改HTTP请求/响应结构，不写App或运行Flutter；后端测试不作为移动端联调。证据见[任务恢复验收](acceptance/task-reservation-recovery.md)。

## 统一入口与Agent配套修改参照（2026-11-16）

只读复核真实App的api_endpoints.dart、http_auth_repository.dart，SHA256仍为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1和d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5。App继续从环境读取两个Base URL；统一域名部署时配置Server origin和Agent的/agent前缀，不修改内部业务路径。本轮没有写App，用户另行明确授权的Agent后端已配套调整；后端代理联调不冒充移动端验收。见[证据](acceptance/ingress-auth.md)。

## Qwen模型切换参照（2026-11-16）

只读真实App的api_endpoints.dart与http_auth_repository.dart，Git HEAD bf23c1b14d847de5561c1ba66bd4192dc308b356、工作树干净；SHA256仍为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1及d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5。本次仅替换后端模型/派生向量与修复内部RAG配置入口，当前App未发现RAG消费；没有修改App或运行Flutter，未将后端测试称为移动端联调。见[专项验收](acceptance/qwen37-vector-switch.md)。

# App 只读参照基线

## 搜索底层端口封装（2026-11-16）

本轮只读复核api_endpoints.dart与http_auth_repository.dart，SHA256仍分别为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1、d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5。公开/内部RAG请求与正文响应不改，变化是底层索引端口、后端工厂和SDK适配位置；阶段诊断名改为index_ready/index_search。未写App、未运行Flutter或独立Agent；914项unit/contract和48项隔离真实PG/Redis/Milvus不是移动端或真实ES验收，见[底层说明](runbooks/milvus.md#底层接口与后端替换)。

## 全仓架构审计参照（2026-11-16）

本轮只读核对实际 `../huahuo-ai/lib`；当前客户端未找到 rag/ingestions、text-ingestions、kb/documents、kb/notes 或 basePartRevisionId 的消费代码，不能把历史 Server 端点当作已接通当前 App。`lib/core/network/api_endpoints.dart` 仍为双 Base URL，其 SHA256 为 `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`；认证客户端 `lib/features/auth/data/http_auth_repository.dart` 为 `d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`，与前次相同。未写App或运行Flutter。用户进一步明确底层只有Note/File两条入库线路，未来业务名称另定；源码检查与8项隔离复现见[审计记录](progress.md)。

## 文档解析客户端协议修复（2026-11-16）

本机同级 `../huahuo-ai` 不存在，标记 UNVERIFIED_APP；未复制、修改或运行 App。此次仅修复后端与外部解析服务的状态/回执校验，App 路由、请求参数、响应 Schema、鉴权和 Task 载荷均未变。Server 契约测试及真实解析响应回放分别留证，不能替代移动端实测，见[验收](acceptance/document-trial-api-20261116.md)。

## 节点默认可用与试用就绪检查（2026-11-16）

只读复核api_endpoints.dart与http_auth_repository.dart，哈希仍为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1与d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5。仅Admin删除节点开关并明确试用未就绪错误，App协议不变；未写App或运行Flutter。

## README 与环境规则（2026-11-16）

只读复核真实 App 的 api_endpoints.dart 与 http_auth_repository.dart；客户端仍从 HUAHUO_SERVER/HUAHUO_AGENT 获取地址，认证沿用既有路径。本期仅文档和服务端部署权限默认值，不改 App HTTP 契约。app:reference:diff 仍报告旧基线已有的认证源码/测试差异与工作树状态变化，未覆盖基线或 App；快照保存在 `.local/readme-test-cloud/app-reference.json`，未运行 Flutter。

## 服务端异常诊断（2026-11-15）

只读复核api_endpoints.dart与http_auth_repository.dart，哈希与本轮开始时一致；仍使用原错误envelope/traceId，不新增客户端参数或暴露stack。未写App或运行Flutter，本轮证据见[验收](acceptance/error-diagnostics.md)。

## 解析节点状态专项（2026-11-15）

只读复核真实App的api_endpoints.dart与http_auth_repository.dart，SHA256仍为`17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`和`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`。本轮调整Admin运行状态、云控制与内网调用边界、发布维护的节点清单及标签；不改App接口或源文件、不运行Flutter。见[验收](acceptance/processing-node-status.md)。

## 发布冒烟只读核对（2026-11-15）

只读核对 App 的 `lib/core/network/api_endpoints.dart`（17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1）及 `lib/features/auth/data/http_auth_repository.dart`（d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5）。冒烟使用已有身份/工作区/任务路由，不新增 App 契约或写 App；证据 `.local/release-smoke/app-reference.json`，见[验收](acceptance/release-smoke.md)。

## Worker 优先交接专项（2026-11-15）

复用前述两份真实App源码参照，前后SHA-256一致；只读证据在 `.local/worker-first-release/app-reference.json`。未修改App或运行Flutter，本轮只补Server交接测试和部署约定，不更改公共协议或验证App长连接重连。见[验收](acceptance/worker-first-release.md)。

## 手动启动与异步回调专项（2026-11-15）

只读复核真实App的api_endpoints.dart及http_auth_repository.dart，SHA256仍分别为 `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`、`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`。本轮仅Server编排、Admin启动入口与内部回调，不修改App或运行Flutter，不把本地后台检查当作移动端验收。见[验收](acceptance/document-async-events.md)。

## 容器演练只读参照（2026-11-15）

真实App的api_endpoints.dart和http_auth_repository.dart只读复核，哈希仍分别为`17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`、`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`，证据`.local/release-rehearsal/app-reference.json`。通用基线仍报告既有工作树差异，未覆盖基线/源码或运行Flutter。本轮容器HTTP、管理会话和文件验证不作为移动端验收。见[演练](acceptance/release-rehearsal.md)。

## 发布基础专项只读参照（2026-11-15）

只读核对真实 ../huahuo-ai 的 api_endpoints.dart（SHA256 `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`）与 http_auth_repository.dart（`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`）；认证HTTP有15秒客户端超时，不能用服务端排空预算代替客户端体验验收。旧通用参照基线报告已有App工作树变化，本轮未覆盖该基线/源码，未运行Flutter。新证据 `.local/release-hardening/app-reference.json`，见[验收](acceptance/release-hardening.md)。

## Prometheus 内部监控参照（2026-11-15）

只读核对 `../huahuo-ai/lib/core/network/api_endpoints.dart` 与 `lib/features/auth/data/http_auth_repository.dart`，前后 SHA256 一致；原双 Base URL、认证 Header 与业务 Envelope 保持。新增指标端口只供 Prometheus 拉取，App 无新参数或接线要求。比对记录 `.local/prometheus/baseline.json` / `audit.json`，未写入 App。

## RAG配置与ENV清理复核（2026-11-15）

仅调整Server配置来源、缓存参数生效及独立Admin分类。实际只读api_endpoints.dart/hash仍17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1，http_auth_repository.dart/hash仍d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5；未改App/运行Flutter，不将后端与浏览器验证当移动端验收。

## 试用弹窗与JSON配置复核（2026-11-15）

本轮只调整Server内部节点持久化和独立Admin界面。只读复核api_endpoints.dart与http_auth_repository.dart，SHA256仍分别为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1、d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5；未写App或运行Flutter，不推进Pxx。

## 分类运行配置只读复核（2026-11-15）

本轮新增独立Admin运行配置，不改变App登录/接口envelope。只读实际 ../huahuo-ai 的 api_endpoints.dart（17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1）及 http_auth_repository.dart（d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5），与开始参照一致。未写App或运行Flutter，后端测试不冒充移动端验收。见[验收](acceptance/runtime-configuration.md)。


## CPU解析机目标切换（2026-11-15）

只读核对实际`../huahuo-ai`的api_endpoints.dart（SHA256 `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`）与http_auth_repository.dart（`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`），内容与前次一致。本轮只换Server内部ECS ID/IP，不改App合约、不写App或运行Flutter。见[验收](acceptance/document-parser-cpu-target.md)。

## prod-callback实测只读复核（2026-11-14）

App仍GIT_UNBORN，api_endpoints.dart/hash `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`、http_auth_repository.dart/hash `d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5` 前后一致，路径仍为 `lib/core/network/` 与 `lib/features/auth/data/`。新异步领取属于Server内部协议；未写App/运行Flutter，也未声称移动端消费新结果通过。见[验收](acceptance/xberg-a10-prod-callback.md)。

## A10 ECI 回退内部调度（2026-11-14）

只读核对 `../huahuo-ai/lib/core/network/api_endpoints.dart`（`17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`）与 `lib/features/auth/data/http_auth_repository.dart`（`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`），当前 GIT_UNBORN。本轮只改 Server 内部云调度，无 App 合约变更；未运行 Flutter 或写 App。见[回退验收](acceptance/document-parser-eci-fallback.md)。

## 图片编辑与查询契约只读核对（2026-11-14）

当前 `../huahuo-ai` 为 GIT_UNBORN。只读核对 `lib/features/inspiration/presentation/inspiration_image_embed.dart`（SHA256 `3b23860d989bf7f9729e092d25d98ef95281492994c4359d590a61c8f7cd3296`），图片仍由 FileImage(File(path)) 读取本地文件，未消费 Server displayMarkdown/imageLinks。全 lib 未找到本轮 Note/RAG 查询／新字段 HTTP 消费者。

双 Base URL 的 `lib/core/network/api_endpoints.dart`（`17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`）与认证 `lib/features/auth/data/http_auth_repository.dart`（`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`）也已核对；三文件前后哈希一致，未写 App 或运行 Flutter 命令。新增响应字段属于 Server CODE/用户确认方案，404/178 后端测试不冒充 Flutter 端到端通过。证据 `.local/markdown-images/baseline.json`、verification.json，见[验收](acceptance/markdown-images.md)。

## Admin 用户列表只读核对（2026-11-14）

当前 App 仍为 GIT_UNBORN。只读核对 `lib/core/network/api_endpoints.dart`（SHA256 `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`）和 `lib/features/auth/data/http_auth_repository.dart`（`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`）；前后哈希及工作树状态一致，记录在 Server `.local/admin-users/app-reference-{start,end}.json`。

新用户列表仅装载在独立 Admin 的 `/admin/api/v1/users`，沿用管理员 Session；App 原有手机号登录和用户 JWT 契约没有变化。没有运行 Flutter 或修改 App，不以管理台浏览器验证冒充 App 端到端验收。见[本轮验收](acceptance/admin-users.md)。

## 文档 HTTP/关键词接线核对（2026-11-14）

只读核对当前 `../huahuo-ai`，仍为 GIT_UNBORN。`ApiEndpoints` 使用 HUAHUO_SERVER/HUAHUO_AGENT；认证 HTTP 客户端保持 Authorization、JSON 与 x-idempotency-key。两文件 SHA256 仍为 `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`、`d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`，完整相对路径同下方基线，记录见 Server `.local/ecs-power/extraction-app-reference.json`。

当前 App 未找到 rag/ingestions、text-ingestion 或 sourceResourceId 的调用代码，本轮端点接线为 Server CODE/用户协议，不冒称 Flutter 端到端通过。只新增后端文件请求可选母资源/批次 UUID、受控产物/图片读取；既有 envelope、Task 身份和原生文本行为保留。未写 App 或运行 Flutter 命令。

## 解析机运行库只读核对（2026-11-14）

当前实际 App 为 `../huahuo-ai`，Git 为 GIT_UNBORN、尚无 commit/remote。再次只读核对 `lib/core/network/api_endpoints.dart`（HUAHUO_SERVER/HUAHUO_AGENT，SHA256 `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1`）及 `lib/features/auth/data/http_auth_repository.dart`（既有 `/api/v1/auth/*`、x-idempotency-key，SHA256 `d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5`）。

本次是内部库和 scheduler 事件监听，不新增 App 请求/响应字段或控制实例接口；未修改或运行 App 命令。源码核对为 CODE，解析协议与真实端到端调用为 UNVERIFIED；只读记录在 Server `.local/ecs-power/app-reference.json`，见[验收](acceptance/document-parser-machine.md)。

## A10续测的App只读核对（2026-11-13）

本轮仍只在Server内使用独立测试链路；读取../huahuo-ai的api_endpoints.dart和http_auth_repository.dart，结束时哈希一致，Git复核GIT_UNBORN。未写App或运行Flutter，GPU/KB协议未冒充App接线。详见[验收](acceptance/xberg-a10-kbxml-retest.md)。

## Xberg T4续测的App只读参照（2026-11-13）

本轮仅在Server内操作独立GPU测试工具、结果和docs；读取../huahuo-ai的api_endpoints.dart、http_auth_repository.dart，两份SHA前后一致，Git GIT_UNBORN，未运行Flutter命令或写App。未把Xberg新KB协议伪装成App接通。详见[验收](acceptance/xberg-oss-kbxml-trial.md)。

## Xberg OSS/KBXML核对与申请未完成（2026-11-13）

新镜像digest c8ad143d…783e25/build xberg-kbxml-v1-20261113-r4已静态核对；新增北京I交换机已加入本机GPU配置。T4单区/四区及A10两档实际申请均NoStock，关闭缓存和570驱动也未成功，无325页解析或性能结果。所有自有调度实例和临时输入已清理，新镜像缓存Ready并保留。长期GPU仍disabled，未改业务/App/数据库。本轮App只读基线仍GIT_UNBORN，两个实际参照文件SHA阶段末一致。详见[本轮记录](acceptance/xberg-oss-kbxml-trial.md)。

## A10测试的当前App只读参照（2026-11-13）

当前只读../huahuo-ai，Git仍GIT_UNBORN。实际读取lib/core/network/api_endpoints.dart（SHA256 17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1）和lib/features/auth/data/http_auth_repository.dart（d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5），阶段末一致。本轮只是独立云端镜像测试，无App接线、Flutter运行或App文件写入；不复用历史huahuo-app提交号，也不宣称客户端解析流程验收通过。详见[本轮验收](acceptance/xberg-a10-native-first-trial.md)。

## 当前只读源码基线（2026-11-12，用户修正目录）

当前 App 根目录为 `../huahuo-ai`，已替换活动 AGENTS、Pxx 规范、默认路径、示例配置及实际本机配置。App Git 根目录一致，分支 main，尚无 commit、未配置 origin，登记为 `GIT_UNBORN`，不沿用旧 App 的 HEAD 或 GitHub 地址。此前 `huahuo-app` 和 Flutter/packages 的材料保留为历史证据，不能用于宣称当前 App 已兼容。

已读 `HttpAuthRepository.sendCode/verifyCode/_post/_readSession` 及认证测试。新 App 明确使用 purpose=sign_in、clientType/clientId、x-idempotency-key、success/data/error envelope，服务端现有认证契约可直接承接；Base URL 从 `HUAHUO_SERVER` 注入，Agent 地址由 `HUAHUO_AGENT` 单独注入。只核对本次认证消费者，不声明其他业务兼容。

| 当前 App 相对路径 | SHA-256 |
| --- | --- |
| `lib/core/network/api_endpoints.dart` | `17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1` |
| `lib/features/auth/data/http_auth_repository.dart` | `3ba7ab4618094cc535860312fed9fe892d233799ed610a321d75ceac75b03bf0` |
| `lib/features/auth/domain/auth_repository.dart` | `7804ece505e60e7c2269bd56068fcd923d024ab7f4448a1cd6d186a42de8aebe` |
| `test/auth_api_test.dart` | `d7ac13fac8f7ec45bae706478a56a03ce93e291df9504aab2502978c36c70eb6` |
| `test/auth_flow_test.dart` | `91cbf6077a98d14af13447f2db8983176b5c053be3c89cb4343cb693dc28fa42` |

`app:reference` 与 `--diff`、本机路径预检通过；未运行 Flutter、pub get、构建、格式化或改动 App。工作树状态摘要与上述文件哈希在本轮结束复核，私有证据位于 `.local/sms-service/`。

## Xberg 新图片策略测试的只读参照（2026-11-12）

App HEAD20f61b78887f9288d1fd3227f326e6374d516f27。只读核对endpoint_catalog.dart及work_ai_task_api.dart，SHA分别c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92、3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e；阶段末一致。本轮仅独立ECI测试和本机证据，没有App API消费接线、Flutter运行或App文件写入，不宣称客户端联调完成。详见[本轮验收](acceptance/xberg-cuda-image-policy-trial.md)。

## 文件解析供应商移除的只读核对（2026-11-12）

App HEAD `20f61b78887f9288d1fd3227f326e6374d516f27`；实际读取 `endpoint_catalog.dart:437` 的工作区Note导入路径、JWT和幂等声明，目录中没有供应商专属API，不能与Server通用 `/api/v1/rag/ingestions` 直接等同。目录文件SHA-256 `c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92`；domain_clients.dart哈希 `28ac16b834fd4bd4491ef25fab26b53ec66f12428ea7cecc7b04b09e1099853e`。本轮仅移除Server外部解析适配器，未写入App或运行Flutter，不声明客户端联调通过。见[移除验收](acceptance/mineru-removal.md)。

## FunASR ECI 申请只读核对（2026-11-12）

App HEAD仍为 `20f61b78887f9288d1fd3227f326e6374d516f27`。实际读取 `endpoint_catalog.dart:805` 的taskDetail/retryTask与 `work_ai_task_api.dart:16` 的任务接口，SHA-256仍分别为 `c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92`、`3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e`。本轮只申请独立FunASR实例，无App写入、Flutter运行或ASR任务接线。见[实例记录](acceptance/funasr-eci.md)。

随后完整音频转写仍由Server本地试验脚本直接调用镜像HTTP完成，没有接入App任务/录音契约；真实响应和重复“嗯”的质量问题独立记录，不作为移动端/语音业务验收。

## Xberg CUDA全文试验只读核对（2026-11-12）

App HEAD仍20f61b78887f9288d1fd3227f326e6374d516f27，两个Task参照文件SHA仍c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92、3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e。真实Task ID查询/重试只读核对；本轮仅云端325页测试，无App写入、Flutter运行或契约接线。见[全文CUDA验收](acceptance/xberg-cuda-full-trial.md)。

## Xberg CUDA镜像试验只读核对（2026-11-12）

App HEAD仍20f61b78887f9288d1fd3227f326e6374d516f27；真实Task ID查询/重试源码只读核对。endpoint_catalog.dart、work_ai_task_api.dart SHA仍c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92、3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e。无App写入、Flutter运行或接口接线；本轮仅临时T4镜像与调用配置测试，见[CUDA验收](acceptance/xberg-cuda-trial.md)。

## Xberg全文试验只读核对（2026-11-12）

App HEAD仍20f61b78887f9288d1fd3227f326e6374d516f27，endpoint_catalog.dart和work_ai_task_api.dart SHA仍c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92、3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e。只读核对真实Task ID查询/重试源码；本轮仅云端全文试验，无App写入、Flutter运行或接口接线。见[全文验收](acceptance/xberg-full-trial.md)。

## Xberg优化对照的只读核对（2026-11-11）

App HEAD及endpoint_catalog.dart、work_ai_task_api.dart SHA与前轮一致，实际Task ID查询/重试契约不变。本轮只测试镜像官方按页OCR/线程参数，未接移动端、改App或运行Flutter。哈希仍c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92、3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e，HEAD20f61b78887f9288d1fd3227f326e6374d516f27。见[验收](acceptance/xberg-optimization-trial.md)。

## Xberg独立测试只读核对（2026-11-11）

App HEAD仍为20f61b78887f9288d1fd3227f326e6374d516f27，endpoint_catalog.dart、work_ai_task_api.dart的SHA仍分别为c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92、3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e。实际源码继续按Task ID查询/重试；本轮仅镜像HTTP前20页测试，无App接线、Flutter运行或写入。详见[验收记录](acceptance/xberg-trial.md)。

## 新镜像对照的只读核对（2026-11-11）

App HEAD仍20f61b78887f9288d1fd3227f326e6374d516f27，既有endpoint_catalog.dart和work_ai_task_api.dart哈希与前述GPU记录一致；只读核对，无Flutter运行或App写入。本轮为独立云端10页测试。详见[对照验收](acceptance/gpu-parse-ocr-trial.md)。

## huahuo-parse 试验核对（2026-11-11）

再次只读核对同级 App HEAD 与下表两个 Task 文件，哈希仍分别为 `c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92`、`3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e`，HEAD 仍 `20f61b78887f9288d1fd3227f326e6374d516f27`。本轮仅运行 Server 本地操作脚本及用户授权的云端容器，不注册 App 路由，不修改 Task DTO，未运行 Flutter 或向 App 写入。

## 阿里云 AK 配置修复核对（2026-11-11）

再次只读核对 App HEAD `20f61b78887f9288d1fd3227f326e6374d516f27` 与下列两个任务文件 SHA-256，均与 GPU 阶段记录一致。仅修改 Server 环境读取、Compose、示例和测试，不改 App 文件或 HTTP/Task 契约，未运行 Flutter。

## GPU 底层模块的只读核对（2026-11-11）

本机 App HEAD 为 `20f61b78887f9288d1fd3227f326e6374d516f27`。工作树原有 iOS 工程/Info.plist、V3 页面、pubspec 及未跟踪设计/资源文件的用户改动；未覆盖、暂存或还原。只读取以下文件，阶段末复核哈希；未运行任何向 App 写入的命令。

| App 相对路径 | 本轮依据 | SHA-256 |
| --- | --- | --- |
| `Flutter/packages/huahuo_api/lib/src/api/endpoint_catalog.dart` | `taskDetail/retryTask/regenerateTask`，805—826 行；目录无 GPU/ECI 管理端点 | `c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92` |
| `Flutter/src/lib/features/work_ai/data/work_ai_task_api.dart` | `WorkAiTaskApiPort`、`getTask/retryTask`、`parseWorkAiTaskDetail`，16—115 行 | `3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e` |

本轮没有新增 App 消费端或修改 HTTP 契约，ECI 内部状态不直接写入移动端 Task DTO。源码核对、Mock SDK 测试和后端契约回归不等于 Dart/真机或真实 GPU 验收。

北京 T4/网络配置细化时再次复核上述 HEAD 与两个 SHA-256，均一致；只变更 Server 内部配置、网络校验和 CLI。真实 VPC/ECS 网络查询不作为移动端或 GPU 计算验收。

一次性真实试申请及初始化元数据修复后再复核上述 HEAD/哈希，仍一致；原用户 App 工作树改动保持。没有新增 App 云资源管理端点，也没有运行 Flutter。实际云端验收独立记录于 `acceptance/gpu-spot-trial.md`。

第二次真实阶段计时再次只读核对上述 HEAD 与两个 SHA-256，均一致；读取实际 `WorkAiTaskApi` 仍按 Task ID 查询/重试。仅补 Server 本地采集与文档，无 App 写入或契约变更。31.785 秒为 Nginx 实例 Ready 的观测时序，详见 `acceptance/gpu-spot-timing.md`，不作为移动端或模型计算验收。

## 知识库检索重构的实际消费者核对（2026-11-10）

本轮仍只读同级 App，未运行 Flutter、生成器、格式化或包管理命令。实际 HEAD 为 `20f61b78887f9288d1fd3227f326e6374d516f27`，本轮证据在忽略提交的 `.local/kb-refactor/app-reference.json`。App 当前有用户自己的移动端界面/iOS改动；未覆盖、暂存或还原，以下契约文件哈希按实际读取内容记录。

| 真实 App 路径 | 核对点 | SHA-256 |
| --- | --- | --- |
| `Flutter/packages/huahuo_api/lib/src/contracts/contract_models.dart` | SharedWorkspaceSearchResult 的 ownerRef、part、revisionId | `5a248f30bd1fa04594072bbd57afe6c70edfa9973fc3627dc03b7edd16aa01a0` |
| `Flutter/packages/huahuo_api/lib/src/api/domain_clients.dart` | note GET 的 revisionId（1257行附近）、part GET 的 partRevisionId（1311行附近） | `28ac16b834fd4bd4491ef25fab26b53ec66f12428ea7cecc7b04b09e1099853e` |
| `Flutter/desktop/lib/features/editor/presentation/editor_workspace.dart` | `_openWorkspaceSearchResult`（2802行附近）、`_openExactWorkspaceNote`；要求part和精确整篇修订 | `a44e26b903c5920943f7d294f660eeec8e143d5e6c815de7201ca1461ef020fa` |
| `Flutter/desktop/lib/features/integration/data/desktop_api_domains_adapters.dart` | 转发整篇与part读取的不同修订参数 | `da448533c040bdd2f06efe74ce17dd76b68a54164b687cd5ea035839b0f27ad1` |

服务端关键词/混合搜索返回 `part=raw`、整篇 Note 的 `revisionId`，另提供 `partRevisionId`。读取整篇和读取part分别验证自己的修订，不再将raw part UUID作为整篇修订。独立真实PG/Redis/Milvus与HTTP契约测试覆盖搜索→精确读取、错误修订和跨用户读取失败；没有宣称执行了Dart运行时或手机联调。旧客户端技术路径仍保留，不在产品界面或集合命名中增加工作区概念。图谱继续按标签关系运行。

以下保留各阶段的原始读取证据。

- 来源仓库：https://github.com/kyriswu/huahuo-app
- Server 根：本机 `huahuo-server`；App 路径相对为 `../huahuo-app`
- 记录时间：2026-10-09
- 当前 commit：`20f61b78887f9288d1fd3227f326e6374d516f27` (`main`)
- 工作树：clean；未执行 fetch/pull/Flutter 命令；App 未修改。

P01 读取并记录哈希的源码证据：

| 路径 | 符号/内容 | SHA-256 |
|---|---|---|
| `Flutter/packages/huahuo_api/lib/src/api/api_client.dart` | `ApiClientConfig`、`buildCommonHeaders`、`resolveAuthHeader`、`buildUrl` | `5916960ae6d0704c440bf01ca96d0730a690aed99cc51630ff754a57ccc160fe` |
| `Flutter/packages/huahuo_api/lib/src/api/api_envelope.dart` | `ApiEnvelopeResult`、`parseApiEnvelope`、`parseApiError` | `fa30b010514105c2ef9b37adc3b5bc37829874ce571537a4bc15badb5d1e4815` |
| `Flutter/packages/huahuo_api/lib/src/api/request_parsing.dart` | JSON object/parser/分页/If-Match 辅助 | `d7bc4c4e662a1de9928577c704d9f27e3c969d014614a30b522c27d78dd83b05` |
| `Flutter/packages/huahuo_api/test/api_foundation_test.dart` | formal envelope 与 Bearer 请求 fixture | `938bcfbed29f1bde7faf76cf751b305c8789c478194d6bc46f02ffa2042ab1fb` |
| `Flutter/src/lib/app/bootstrap/core_provider_module.dart` | `HUAHUO_API_BASE_URL`、Debug HTTP/非 Debug HTTPS 校验 | `d084b55a9ecb2f56d0bf9c3558f530deb088ac9aea4949bda7dec9edf00b62cb` |

本阶段核对结论：App 发送 `Accept`/JSON、`X-Trace-Id`、`X-Request-Id`、客户端/设备/平台/locale/timezone 头；有 token 时发送 `Authorization: Bearer …`；endpoint 路径自身包含 `/api/v1`；严格成功响应为 `{success:true,data,traceId}`，失败为 `{success:false,error,traceId}`。后端 health 和错误 envelope 保留这些关键字段，健康以外未提前声明业务兼容。

`config/app-reference.local.json` 与 `docs/app-reference.local.json` 是被忽略的本机路径/哈希记录；`node scripts/app-reference.mjs --diff` 在阶段末返回无差异。App 后续变化需先更新参照，再核对受影响契约。

## P02 读取证据

阶段开始和结束均确认同一 App commit `20f61b78887f9288d1fd3227f326e6374d516f27`、`main`、工作树 clean；未执行 fetch/pull 或 Flutter 命令。读取入口覆盖 Auth、workspace、onboarding 与 profile：

| App 相对路径 | 符号/契约用途 | SHA-256 |
|---|---|---|
| `Flutter/packages/huahuo_api/lib/src/auth/auth_client.dart` | AuthClient：sms/login/refresh/status/timezone 请求 | `1ce22418b975e37fa24799e1f291fa3b98fc466196ac79c6ef6bddd327ce8bc2` |
| `Flutter/packages/huahuo_api/lib/src/api/endpoint_catalog.dart` | auth/me/workspace/onboarding endpoint 路径与方法 | `c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92` |
| `Flutter/packages/huahuo_api/lib/src/contracts/contract_models.dart` | SharedWorkspace* 与定位 DTO 解析 | `5a248f30bd1fa04594072bbd57afe6c70edfa9973fc3627dc03b7edd16aa01a0` |
| `Flutter/packages/huahuo_api/lib/src/workspace/workspace_lifecycle_client.dart` | workspace CRUD、If-Match、幂等键 | `658057db0bb1581f0433866ce53638c86f2a9392f093a0718629ba672f2e5472` |
| `Flutter/src/lib/features/auth/data/auth_api.dart` | 登录字段、token/status 解析 | `0c78f60b36631ded7f5ea5766c2e97064e62e938a8d8f7b01a5ce11e2489e755` |
| `Flutter/src/lib/features/onboarding/data/onboarding_api.dart` | content line/creative positioning 字段别名与 completion 解析 | `1e7ea2e0ba6061a95999b5d2e507ceb4e9bad2814984ed0ca2faeb7088041675` |
| `Flutter/src/lib/features/onboarding/data/onboarding_progress_repository.dart` | 本地 onboarding draft：mode/stepIndex/answers/deferredAt | `2c65b2034fbcea6745b62d48e31c7a7acd1952d7372075dc0986af68822e36ea` |
| `Flutter/src/lib/features/ui_v3/application/user_profile_controller.dart` | profile load/save、displayName/avatar 引用 | `e8f61a54bc42869df76391dc2d877667b860a5cd534ef8b5fa508aa8722a3437` |

契约证据链已记录于 `docs/adr/0002-identity-workspace.md` 和 `docs/contract-compatibility.md`。App 只读；新增云草稿与服务端 logout 是后端先行契约，提案见 `docs/app-change-proposals.md`，未修改客户端。

关键定位行号（对应上述哈希）：`auth_client.dart:16` 请求短信、`:34` 登录、`:51` 刷新；`auth_api.dart:265` 登录、`:529` status 解析、`:740` workspace 解析；`contract_models.dart:117` Summary、`:158` BootstrapResult、`:189` Detail；`onboarding_api.dart:163` 创建、`:291` 包装解析、`:455` ID 别名；`onboarding_progress_repository.dart:11` snapshot、`:166` repository；`user_profile_controller.dart:178` load、`:226` save、`:481` profile 解析。

## P03 读取证据

| App 相对路径 | 符号/用途 | SHA-256 |
|---|---|---|
| `Flutter/packages/huahuo_api/lib/src/api/endpoint_catalog.dart` | taskDetail/retry/regenerate/runningTasks、Agent Run events/stream 路径 | `c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92` |
| `Flutter/src/lib/features/work_ai/data/work_ai_task_api.dart` | task detail/retry/regenerate 请求和严格字段解析 | `3075a15afa3ce959b83c3ffe38555562cdfe5a8d3c241f1828a99263a4151a6e` |
| `Flutter/src/lib/features/work_ai/domain/work_ai_task.dart` | WorkAiTaskInfo 状态/错误/重试模型 | `0539c7714263bbe6e870e5c626f6cd09ad88fbd589160c1a0ac05bd767496db4` |
| `Flutter/packages/huahuo_api/lib/src/api/domain_clients.dart` | AgentRunClient detail/events/Last-Event-ID | `28ac16b834fd4bd4491ef25fab26b53ec66f12428ea7cecc7b04b09e1099853e` |
| `Flutter/src/lib/features/chat/domain/assistant_runtime.dart` | run 状态、事件流和 afterSequence 抽象 | `afe8ac28c7b12bad260daeb1beee9b3a12bdadc1d5370cbec183248753bd311c` |
| `Flutter/src/lib/features/chat/data/remote_project_assistant_runtime.dart` | 远端 run/events 请求 | `9148a9d89005fc1d2176799a8271967cceee80fc9dcd44ac130927a2d7fc87ab` |
| `Flutter/src/lib/features/chat/application/chat_run_tracker.dart` | 断线补读、顺序游标和终态判定 | `dbfccde4b121bcc2a39663fba0d44045191c50e79049e1630b1f190edbb2134b` |
| `Flutter/src/lib/features/onboarding/application/initial_positioning_task_coordinator.dart` | 定位任务 receipt/status 恢复 | `1dbd9537afe3a7501d2b7f18a66ffffafd595c89d876dd1a01f0b58fb9b9a566` |

## P04 读取证据

App commit 仍为 `20f61b78887f9288d1fd3227f326e6374d516f27` (`main`)，工作树 clean；未 fetch/pull、未运行 Flutter 命令、未修改 App。P04 读取文件及 SHA-256：

| 路径 | 符号/用途 | SHA-256 |
|---|---|---|
| `Flutter/packages/huahuo_api/lib/src/billing/account_usage_client.dart` | membership、account credits、run usage、home quota 请求 | `74fdaf7e88715720396667b73ea5968e24a1854d9ab0baf6ab843b169b2b6c00` |
| `Flutter/packages/huahuo_api/lib/src/billing/account_usage_models.dart` | SharedAccountMembership/CreditSummary/RunUsage 严格解析 | `846d945b76b2d955ef5f18c038b8a465fa30f67d487765ee5e21f534dad4c2b5` |
| `Flutter/packages/huahuo_api/lib/src/billing/account_quota_balance.dart` | quotaSummary.balances、整数/日期解析 | `2e0a3b4a5e011c48c1c75d64ce72a6df91bb69cc14f7d52a7a38ab69ae5fb1fb` |
| `Flutter/packages/huahuo_api/lib/src/api/endpoint_catalog.dart` | membership/accountCredits/runUsage/home endpoint 路径 | `c91cdd32b5f7ca9a9da082b1407b45ebb0f4d7ed88acea61219cb7059ccbed92` |
| `Flutter/src/lib/features/billing/data/account_usage_repository.dart` | App billing result mapping and unavailable behavior | `c8ca48ef42bd8d5569c4ff61634346c1db8cd5e095b9b9152c16b4c0077e7a89` |

P03 仍确认 App 工作树 clean、未修改、未运行 Flutter 命令；`node scripts/app-reference.mjs --diff` 返回无变化。

## P05 参照记录

App commit `20f61b78887f9288d1fd3227f326e6374d516f27`，`node scripts/app-reference.mjs --diff` 返回 `headChanged:false,statusChanged:false,changedFiles:[]`。本阶段读取上传客户端、媒体资源删除客户端、端点目录，以及聊天/相册/头像播放解析；App 只读且未修改。

## P06 参照记录

本阶段追加核对 `domain_clients.dart`、`contract_models.dart`、`api_contract_manifest.dart` 与 `endpoint_catalog.dart` 中的 folders/notes/parts/search/relations/content-navigation 契约。App HEAD 仍为 `20f61b78887f9288d1fd3227f326e6374d516f27`，只读工作树无变化。

## P06 标签化补充修订（只读）

App HEAD `20f61b78887f9288d1fd3227f326e6374d516f27`，原基线差异为空；新增以下有针对性的参照文件后扩充哈希基线。未运行 Flutter/生成器或修改 App。

| App 路径 | 用途 | SHA-256 |
|---|---|---|
| `Flutter/src/lib/features/ui_v3/data/knowledge_user_metadata_repository.dart` | 20 标签/24 runes 上限与字面去重 | `dd441629534349c44c2dccf104b503aa1408fa0728e6d05e6ffcffe63874bcbe` |
| `Flutter/src/lib/features/ui_v3/application/knowledge_library_controller.dart` | effectiveTags/updateEffectiveTags 当前本地写入 | `b4753a8a25780f8b32e023b5021588e005511bbd721bd7fd39b2746f1fb516ef` |
| `Flutter/src/lib/features/ui_v3/data/mirofish_graph_api.dart` | 请求 content-navigation/overview | `21d60697079edc9c229113d7625f3729ea1ff6022d4da64b2bcf5f4d8459d8ae` |
| `Flutter/src/lib/features/ui_v3/data/mirofish_graph_mapper.dart` | items/path/revision-or-version 解析，当前忽略后端 edges | `4be2d9e6f442976576e814bece6bf206e1f6361207095256bbca51d24ddaeb06` |
| `Flutter/src/lib/features/ui_v3/data/graph_snapshot_mapper.dart` | 通用 nodes/edges 接受 id/source/target/kind | `a0fb56e131ba05024a1b28de06e3e7ec87629cb00e48f53ff47564356356545d` |
| `Flutter/src/lib/features/ui_v3/data/graph_repository.dart` | 当前图谱注入与加载边界 | `f4d2353747641f895c8140123d464974ac3b4b3e2a10296787184846d6077f9d` |

请求和解析器另核对 domain_clients.dart:1372/1387、contract_models.dart 的 Search/ownerRef/relative path/敏感字段白名单，后端真实 Fastify + PG 的 tags CRUD、search、navigation 测试覆盖这些数据形状；没有执行 Dart runtime 或手机联调。

本地只读核对 `lib/features/home/data/cd_content_asset_repository.dart` 第 1084 行，列表仍将每个选项直接传给 `CDContentAssetKind.fromWire(value)`。联调时需要读取选项对象的 `kind`，例如 `image`。缺少图标时仍显示类型。没有修改或运行 App。

## 录音卡默认标题（2026-12-24）

App 535fcb2 上传音频时按文件格式补齐扩展名，归档时默认沿用录音卡记录名。转写成功且原音有效时，标题与原文件名或该录音的 `recordingKey` 完全一致才参与自动命名。[调用链与验收](acceptance/content-asset-titles.md#录音卡原始名称2026-12-24)
