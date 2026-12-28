# 创作页外部链接导入

合并至 test 后，链接提取与纲要迁移分别为 0010、0011。下文的历史验收记录沿用 liuyucheng 当时的编号 0007、0008。

## HTTP 契约

创作页用现有鉴权和 `X-Idempotency-Key` 调用 `POST /api/v1/link-extractions`，请求体为 `{"sourceKind":"home_upload","url":"https://mp.weixin.qq.com/s/example","thoughts":"提取文章开头两句"}`。thoughts 为选填字符串，最多 1000 字符。省略、空串或纯空白均使用已发布的 smart_outline；有内容时按用户要求整理。HTTP 202 的 `data.taskId` 标识已持久化的任务。无效 URL 或未支持域名在受理前返回 400。

`GET /api/v1/link-extractions/{taskId}` 使用同一账号的登录态。处理中返回 HTTP 200 和 `data.state`；成功后从 `data.result` 读取 title、platform、contentType、markdown、contentAssetId，失败后从 `data.error` 读取 code、userMessage、retryable。终态为 succeeded、failed 或 cancelled。其它用户、非链接任务或不可见的结果资产返回 404。创作页保存 taskId，断线后继续查询。

原文入库后，导入任务即为 succeeded，原文 Markdown 可直接使用。新导入的 `result.outline` 包含独立的 `taskId` 和 `state`，继续轮询同一查询接口至纲要终态。成功时 `outline.markdown` 为本次任务生成的纲要，当前选择以资产详情为准；失败时读取 `outline.error.code` 和 `retryable`。允许重试时，携带用户凭据和新的幂等键调用 `POST /api/v1/tasks/{纲要任务ID}/retry`，请求体为 `{"stage":"runtime"}`。原文无需重复导入。历史成功任务没有 `result.outline`。

纯图笔记和带配文的文章均保存原帖 Markdown。自动纲要和手动调用 `POST /api/v1/ai-template-runs` 时，服务端读取指定原文版本，按原帖顺序组装文字和所有原图，模型在一次请求中生成纲要。已有导入记录不补跑，用户按当前原文手动整理时可以直接使用这条链路。

内嵌的已认领 Resource 批量签发公网 HTTPS OSS 地址。外站图片沿用公共媒体下载器的 DNS、重定向和文件检查，每张最多 20 MiB，支持 JPEG、PNG、WebP 和 GIF。下载成功后临时转存 OSS 并签发地址，所有原图齐备才调用纲要模型。临时对象在生成结束后由现有清理器回收，原帖继续保留原始图片引用。图片准备失败时，`result.outline.error.code` 返回相应的 `AI_TEMPLATE_IMAGE_*` 错误。手动生成读取当前原文，也使用相同的准备逻辑。

隔离集成用例使用真实 PostgreSQL、Redis、Server 和 Worker，配合小红书元数据、下载、OSS 和 Agent 替身，检查单次模型调用的有序原图、有配文和纯图片、九张图、版本冲突、显式重试、无效图片以及临时对象清理。[链接导入用例](../../tests/integration/content-assets.test.ts)

生成队列的 Worker 校验租约、账号和资产归属后，通过共享的 HUAHUO_AGENT_BASE_URL 调用手动纲要使用的 Agent 接口。生成固定原文版本和已发布模板，输入上限沿用现有纲要服务的 50,000 个 UTF-16 码元。写回时校验原文及初始纲要的版本，原文版本变更时任务结束为 AI_TEMPLATE_SOURCE_CHANGED。仅纲要被修改时保留成功结果和用户当前选择。旧导入任务可以继续保存原文。已受理的链接纲要在原会话失效或旧输入缺少鉴权方式时仍可继续。Agent 的执行结果未知时，Worker 保留原文并停止重试。

按完整 hostname 在本地识别平台。五个三方来源默认使用 JustOneAPI，均可手动切换到 DataXAPI。抖音、小红书、B 站和公众号还可选择 TikHub。[供应商选型、在途请求与分 P 恢复验收](../link-resolution.md)记录了切换边界及各供应商的差异。Worker 按路径提取作品 ID。对 xhslink.cn、xhslink.com、www.xhslink.com、v.douyin.com 和 b23.tv，只读短链首个跳转响应的 Location。同平台长链含 ID 时直接请求详情。没有取得 ID 时仅使用已选供应商支持的分享解析，TikHub 的 B 站路径要求先取得 BV 号。跨平台或未收录目标停止处理。仅 Worker 读取所选供应商的 JUSTONE_API_TOKEN、TIKHUB_API_TOKEN 或 DATAXAPI_KEY，缺少令牌时任务记录 LINK_PROVIDER_UNAVAILABLE。下表记录默认供应商的行为。设计与后续确认见[评审稿](https://r1mn4zjib7v.feishu.cn/docx/ZIL2dB2ICoSstVxv6CQcCCCCnMc)。

| 来源 | 当前行为 | 联调关注点 |
| --- | --- | --- |
| 小红书 | V1 提取笔记与有序图片。视频缺少直链时用 V6 查同一笔记的 MP4 媒体地址 | 需供应商返回可访问且有 AAC 音轨的媒体。[笔记详情](https://docs.justoneapi.com/zh/api/xiaohongshu-rednote/note-details-v1) |
| 抖音 | 普通视频优先取供应商明确标为 MP4 且声明体积较小的一档。作者关闭下载时仅尝试播放地址，缺少有效播放地址时返回 `LINK_MEDIA_URL_UNAVAILABLE`。私密或禁止访问的作品返回 `LINK_PRIVATE`。图集沿用图片导入 | 同作品的不同版本可共用资源标识；按文件摘要和实际地址去重。[视频详情](https://docs.justoneapi.com/zh/api/douyin-tiktok-china/video-details-v2) |
| 哔哩哔哩 | 公开免费视频关闭下载时仍尝试提取。逐 P 核对稿件、当前 CID 与页码，优先使用 DASH 独立音轨，可使用对应分 P 的完整媒体文件 | 多 P 缺少任一集的地址时在转写前返回 `LINK_PART_MEDIA_UNAVAILABLE`；单 P 缺地址返回 `LINK_MEDIA_URL_UNAVAILABLE`。[视频详情](https://docs.justoneapi.com/zh/api/bilibili/video-details-v2) |
| 微信视频号 | 识别 `weixin.qq.com/sph/{id}` 和 `channels.weixin.qq.com` 的视频分享页。使用字符串作品 ID 获取临时直链，转写后保存正文并提交纲要任务。返回 `wechat_channels` 和 `video` | [基本信息](https://docs.justoneapi.com/zh/api/wechat-channels/video-basic-info-v1)、[下载链接](https://docs.justoneapi.com/zh/api/wechat-channels/video-download-url-v1)。需用真实分享样本验证直链可用性 |
| 微信公众号 | 解析 HTML 正文，原位置保留图片。混排文章以封面替换播放器，缺封面跳过。纯视频进入媒体分支 | 用实际图文和付费试读样例核实播放器属性与访问标志。[文章详情](https://docs.justoneapi.com/zh/api/wechat-official-accounts/article-details-v6) |
| 小宇宙 | 从公开免费单集分享页取得音频直链，再使用现有转写链路。节目标题用于资产命名，正文只来自转写结果 | 支持 `/episode/{id}`。节目主页、付费或私密单集、缺少音频直链的单集会结束导入任务并返回对应业务错误 |
| 花火 | 预留独立适配器。缺少实现时返回 `LINK_SOURCE_UNAVAILABLE` | `HUAHUO_SHARE_HOST` 可指定分享主机。仍需核对分享标识的有效性与分享范围 |

### 小宇宙单集导入

Worker 直接读取公开分享页的单集数据。单集 ID 用于校验页面和媒体节点，标题用于命名。节目说明、评论、图片和视频画面均跳过。成功后 `result.platform` 为 `xiaoyuzhou`，`result.contentType` 为 `audio`，`result.markdown` 和资产「内容」均显示转写文字。自动纲要以这份正文为输入。需要 OSS 和 FunASR 已启用，沿用既有音频转换和任务查询流程。

2026-12-09 使用新适配器读取真实示例页，取得约 122 分钟的 M4A 直链，音频 CDN 返回 HTTP 200 和 `audio/mp4`。用项目原生提取器离线将合成 AAC/M4A 转换为 16 kHz 单声道 PCM16 WAV。本地隔离集成测试覆盖 API、Worker、PostgreSQL、Redis、转写签名回调、正文回读及纲要输入，共通过 613 项、跳过 9 项。该套件的下载、音频转换、OSS、FunASR 和 Agent 使用测试替身。App 已支持用原任务 ID 轮询异步导入，当前前台等待上限为 2 分钟，后台会继续处理。[示例单集](https://www.xiaoyuzhoufm.com/episode/69f0d90f740bacea8777122d) · [集成测试](../../tests/integration/funasr-workflow.test.ts)

### 视频链接到正文

1. API 受理链接，返回原导入 `taskId`。Worker 在 60 秒的详情解析预算内检查作品的访问状态并取得媒体地址。付费、私密、删除、访问状态不明或缺少直链的作品分别返回业务错误。
2. Worker 用受控下载器获取媒体，每次跳转都校验目标地址。本地 C/libav 程序从 MP4/MOV 系列容器提取 AAC 音轨，输出 16 kHz 单声道 PCM16 WAV。原视频和中间文件用完即从临时目录移除。OSS 暂存 WAV，数据库记录对象身份、版本和节点顺序，重试时可重新解析短期播放地址。
3. Worker 按分段顺序创建 FunASR 子任务，导入任务转为 `waiting_external` 并释放执行槽。FunASR 使用已有的 multipart、签名回调及结果补查。子任务终态唤醒原任务，Scheduler 可以补发丢失的唤醒。单次详情解析的 60 秒预算仅用于解析。
4. 全部转写成功后，Worker 按原顺序生成 Markdown，在同一事务内创建一份链接资产、提交原任务并创建独立纲要任务。调用方查原 `taskId` 即可看到结果。任一分段失败会终止后续处理并返回原因。按次收费的环境按成功的 FunASR 分段结算，后续分段失败时已成功分段仍计费。子任务终态后，维护队列按对象身份清理临时 WAV。

运行依赖包括 Worker 的所选供应商凭据、OSS 和 FunASR 配置及 C 二进制。未启用转写时，图文导入继续工作，需要转写的视频返回 `LINK_ASR_UNAVAILABLE`。无语音返回 `FUNASR_NO_SPEECH`。下载上限 2 GiB，C 程序接收时长不超过 6 小时，WAV 上限 1 GiB。

## 图片、事务与重试

抖音链接导入先校验访问权限和作品 ID。JustOneAPI 和 TikHub 都根据实际内容选择图文或视频，无需匹配 `aweme_type`。完整图集优先于视频。图集逐张从 `images[].url_list` 选择 HTTPS 展示地址，优先 JPEG，其次是 PNG、WebP 或 GIF。同一优先级按供应商顺序选择，保留签名参数和原帖图片顺序。无明确格式的地址仍可作为备选。若某张图只有已知的 VVIC 版本或无有效展示地址，尝试使用可用视频，缺少视频时返回 `LINK_ACCESS_UNKNOWN`，不会保存缺图的正文。没有图集且没有可用视频时返回 `LINK_MEDIA_URL_UNAVAILABLE`。历史链接资产读取已保存的正文，需在 Worker 更新后重新导入才能重新选图。

本地验证使用替身请求回放 JustOneAPI 的类型 61 样本，解析出一个视频节点和 5 组候选来源。单元测试覆盖缺失或冲突的类型值、图集优先、视频回退及受限作品拒绝。未请求真实媒体或执行转写。

2026-12-12 核对作品 `7718011236579297979` 的六张图，真实 CDN 对首选 VVIC 和备选 JPEG 均返回 HTTP 200。本机 Apple ImageIO 对第一张图的 VVIC 解码失败，同图 JPEG 解码成功。用用户提供的 JustOneAPI 响应在本地模拟短链跳转和供应商请求，解析生成的六个 Markdown 图片地址与原响应中的六个 JPEG 签名地址逐一相同。App 源码的 `CDImportAnalysisMarkdown` 使用 HTTPS 网络图片，解码失败会显示“图片无法显示”。[链接解析回归](../../tests/unit/link-extraction.test.ts)

链接资产允许标准 Markdown 外部 HTTP(S) 图片 URL。外部图片和封面保留原位置与 URL。链接资产的创建、详情与后续编辑共用该规则；自有 OSS 和 Resource 引用继续校验归属。

24 小时内，同用户、同键、同 URL、去除首尾空白后相同的 thoughts 重放原 taskId。URL 或提取要求不同返回 409 IDEMPOTENCY_CONFLICT。遇到有效的旧同步回执返回 409 LINK_LEGACY_RECEIPT，避免重复创建资产。提交事务记录任务输入、幂等回执、首个事件和投递记录。Worker 完成事务核对租约，在同一事务内创建资产、写入 content_jobs 的 import 关联并标记任务成功。输入放在 task_inputs；关联记录来源平台、内容类型、资产标识和纲要任务 ID。再次查询返回资产当前标题及 raw 正文，保留原提取的平台和内容类型。删除资产后查询返回 404。

## 验收证据

2026-11-27 用 Worker 的真实首跳请求验证了三条分享短链：小红书取得 noteId `6b043504000000001f016668`，抖音取得 videoId `7703532570956352778`，B 站取得 bvid `BV1XJxf69Ed3`。测试在详情请求发出前截获参数；真实作品详情及视频转写仍待联调。

在含既有标签任务的隔离库从 0006 直接升级至 0007，核对了任务行保留、来源字段为空、快照表不存在、业务外键为零；重跑迁移时待执行数为零。

隔离 PostgreSQL / Redis 上用真实 API 与 Worker 数据库角色验证了迁移 0007、幂等并发、用户隔离、失败提示、唯一资产、编辑后的最新标题及正文及删除后的可见性。平台内容采用测试替身。既有 FunASR 用于录音和音频资产；真实平台视频到转写结果仍待联调。

2026-12-07 只读核对 App 的 `CDContentAssetRepository.waitForLinkExtraction`。客户端已按任务 ID 每 2 秒轮询，并接受 `waiting_external`。单次前台等待上限 2 分钟，超时会结束本次等待；服务端继续处理，同一账号仍可用原任务 ID 查询。[飞书设计稿](https://r1mn4zjib7v.feishu.cn/docx/ZIL2dB2ICoSstVxv6CQcCCCCnMc)

2026-11-30 使用隔离 PostgreSQL / Redis 验证了 0007 升至 0008、零物理外键、迁移重放、默认与自定义纲要、旧任务输入、幂等冲突、写入前编辑保护以及单独重试。平台解析与 AI 生成使用替身。

Apifox「花火AI」主分支已通过新版 MCP 回读核对提交接口的 thoughts 和查询接口的 result.outline。[提交链接任务](https://app.apifox.com/project/8965877/apis/api-541196538) · [查询链接任务](https://app.apifox.com/project/8965877/apis/api-542251357)

### 0019 与版本交接

以测试 ACK 最近成功版本 `73dc6ff` 为基准追加 0019。它记录链接任务、媒体分段及 FunASR 关联，历史音频任务继续关联原资产。隔离库从 0018 升至 0019，并验证重复迁移和角色权限。

任务兼容判断适用于测试环境已有的有序发布流程。先迁移，再按 Worker → Scheduler → API → Admin 更新。控制器等旧 Worker 全部退出后才更新 API。旧 API 写入的链接任务缺少转写准入信息，新 Worker 对这些任务沿用原行为。API 交接期间，数据库会拒绝旧回调处理器把新链接的成功结果记录为空；新版可通过回调重投或补查保存正文。回退旧 Worker 前须停收新视频链接，并先让已受理的链接转写任务结束。

### 2026-12-07 本地验收

类型检查、ESLint、构建以及 1,345 项单元和契约测试通过。隔离集成测试通过 559 项，7 项可选测试跳过。测试使用真实 PostgreSQL、Redis 和 BullMQ；以测试替身提供平台详情、CDN 文件、OSS 存储和 FunASR HTTP 协议。

从抖音分享短链入口提交合成 MP4，实际运行当前仓库构建的 Linux ARM64 提取器。FunASR 替身逐字节核对收到的 16 kHz 单声道 PCM16 WAV。Worker 重启并收到重复签名回调后，原任务返回转写正文和纲要任务 ID，且只生成一份链接资产。附加用例覆盖跨用户读取、旧版任务交接、积分结算、取消、分 P 中途失败、临时对象回收及唤醒丢失。真实平台作品、目标环境 OSS 访问和模型识别质量仍需环境联调。

默认 `pnpm test:integration` 使用转换替身。本地已有原生验收夹具时，可用 `pnpm test:integration --video-native-fixture=/绝对路径` 重跑。目录应包含合成输入 `input.mp4`、预期音频 `output.wav` 和调用提取器的可执行文件 `convert`，后者的两个参数分别为输入、输出路径。


### 2026-12-07 音轨版本与失败归因

在所有者许可下载的一条抖音作品上，原始播放文件和小码率版各含 28.839 秒的 HE-AACv2 音频。ARM64 提取器修正 MP4 起始裁剪后，两份文件均输出 461423 个 16 kHz 单声道采样，与独立解码器的帧数相同。该作品的 H.264 播放版和下载版继续输出与修复前逐字节相同的 WAV。测试文件及限时地址保存在本机，仓库仅记录验证结果。

同一资源的镜像用于下载失败时的有限重试。某个地址返回 401 或 403 后，继续尝试供应商为该分 P 返回的其他地址。原生提取器确认媒体不可解码时尝试另一个版本；进程未能运行时返回 `AUDIO_EXTRACTOR_UNAVAILABLE`。下载器区分来源拒绝读取（`VIDEO_DOWNLOAD_FORBIDDEN`）和返回网页等非媒体内容（`VIDEO_DOWNLOAD_NOT_MEDIA`）。候选及限时地址只在当前尝试中使用。所有版本共用单个分 P 的下载字节预算，每个分 P 最多尝试四个地址。

B 站单 P 和双 P 的真实详情均包含当前 P 的三档 AAC-LC。双 P 的响应只提供 P1 音轨，P2 只有目录项。本机网络读取主地址得到 HTTP 403；即使能取得媒体元数据，也须分别验证实际 Worker 的 CDN 可读性和逐 P 交付。客户端继续向 `POST /api/v1/link-extractions` 提交链接，并从原任务的 `data.error` 读取错误。已核对 App 的 `CDContentAssetRepository` 提交、轮询及错误显示路径。

本地回归使用一条公开单 P 视频。修改前四个候选地址均被 B 站 CDN 拒绝。下载器现在只对 `bilivideo.com` 和 `bilivideo.cn` 的媒体子域发送 B 站公开站点的 Referer 与花火 User-Agent，每次跳转重新判断。本地 HTTP API 受理短链，Worker 从真实 CDN 下载并用原生提取器生成 10,347,634 字节的 16 kHz WAV，随后在隔离数据库中创建转写任务。详情接口使用 B 站公开数据模拟 JustOneAPI 响应，WAV 使用本地存储替身，真实 JustOneAPI 与 FunASR 链路待联调。

## 微信链接验收

App 的 `cd_paste_asset_link_sheet.dart` 提取 HTTP(S) 链接，提示文案已包含公众号，尚未列出视频号。公众号沿用 `wechat`，覆盖 `mp.weixin.qq.com/s/{id}` 和 `/s?__biz=…`。视频号独立识别，资产卡复用微信图标。

[单元测试](../../tests/unit/link-extraction.test.ts)覆盖分享参数、长 ID、受限内容和无效直链。[媒体恢复测试](../../tests/integration/link-media-recovery.test.ts)在独立 PostgreSQL 和 Redis 上验证转写完成后只写入一份视频资产，且恢复时不重复查询供应商。供应商、媒体转换、对象存储和转写结果使用替身，未调用付费服务。

### 2026-12-28 两条真实微信链接联调

仅用开发联调凭据验证下列两个样本。使用本机隔离 PostgreSQL、Redis、BullMQ、Fastify 和 Worker。任务及资产数据随临时库回收，未修改已有实例的供应商配置。以下 ID 只用于核对本次执行。

| 样本 | 导入和回读结果 |
| --- | --- |
| [如何用《玉树芝兰》入门数据科学？](https://mp.weixin.qq.com/s/LmWJGCLyddA9sAM7arYpag) | 默认 JustOneAPI 文章详情两次返回业务码 301。在隔离库选择 TikHub 后，导入任务 `c558fe08-2e79-41fa-9cbc-1edccb111eb4` 与纲要任务 `28ed6dca-01e6-49ef-9780-482d1b847cd4` 均成功。资产 `40624b29-5a99-444a-b1c7-0fad718bb20e` 为 link。资产原文 9,731 字符，纲要 4,666 字符，分别与导入查询中的正文和纲要逐字一致。 |
| [阳光明明是白的，天空为什么偏偏是蓝色？](https://weixin.qq.com/sph/AXwsQHdvu9) | 默认视频号详情接口对短链和微信跳转页均返回业务码 301。独立诊断用 TikHub 取得同一作品 ID，交给 JustOneAPI 下载地址接口，带及不带可选参数均返回 301。末次诊断任务 `ab76d64d-cbbe-458e-84e1-a10e6e6e5382` 停在 `retry_scheduled`，错误为 `LINK_PROVIDER_UNAVAILABLE`，关联资产记录为 0。TikHub 的媒体单独交给项目原生提取器，退出码 3，输出 0 字节。未进入转写或纲要生成。 |

公众号正文和图片来自真实链接，临时对象存储使用本地 OSS 替身。未配置花火 Agent，联调通过本机协议适配服务把模板和图文输入发送给真实 DeepSeek Flash，生成一次，模型报告 13,136 tokens。未验证部署环境的 Agent、OSS 及其网络。视频号的跨供应商诊断仅在测试工具执行，应用未增加自动切换。两条样本的默认配置均未通过本次端到端验收。

### JustOneAPI 视频号单独复测

2026-12-28 20:02（北京时间），仅使用开发联调 JustOneAPI 凭据复测 [同一条视频](https://weixin.qq.com/sph/AXwsQHdvu9)。微信短链正常跳转，分享页的 id 与短链末段相同。先通过当前 `createLinkExtractor` 和 `JustOneApiAdapter` 原样请求，再在测试传输层仅替换 `feedInfo`，核对[官方基本信息接口](https://docs.justoneapi.com/zh/api/wechat-channels/video-basic-info-v1)支持的另外两种输入。

| feedInfo | HTTP | 业务码 | JustOneAPI requestId |
| --- | --- | --- | --- |
| 原始分享链接 | 200 | 301 | `899cd2a79141402d813c826fab1327ca` |
| 短 ID `AXwsQHdvu9` | 200 | 301 | `5624e14d8a83428f803fb414b3c4b249` |
| 微信跳转后的 finder-preview 链接 | 200 | 301 | `5f0207d9d105480f82af94a96841f28e` |

三次均返回 `COLLECT FAILED, SEND REQUEST AGAIN`，无 data。服务端映射为 `LINK_PROVIDER_UNAVAILABLE`。未取得 object_id，本轮未调用付费下载接口，未进入转写、资产写入或纲要生成。同期查询 JustOneAPI [详情健康报告](https://api.justoneapi.com/status/api-health/detail?api=%2Fapi%2Fweixin-channels%2Fget-video-basic-info%2Fv1)和[下载健康报告](https://api.justoneapi.com/status/api-health/detail?api=%2Fapi%2Fweixin-channels%2Fget-video-download-url%2Fv1)，两者均为 `UNHEALTHY_ZERO`，`successRate24h=0`。报告随时间变化。

### TikHub 视频号完整详情与音轨复测

仍使用 [同一条视频](https://weixin.qq.com/sph/AXwsQHdvu9)，通过开发联调凭据向 `POST /api/v1/wechat_channels/v2/fetch_video_detail` 提交 `share_url` 和 `raw=true`。HTTP 与业务码均为 200。视频时长 70 秒，两档视频均标有音频码率，但 `audioSpec`、`hlsSpec.hlsList` 和 `subtitleInfo` 均为空。媒体带加密信息，返回值中没有独立可读音轨或字幕。

使用仓库的 `downloadVideo` 通过 HTTPS 下载该次返回的媒体，取得 2,317,898 字节。隔离容器中运行花火原生 `audio-extract`，退出码 3，提示无法从 MP4/MOV 提取 AAC，WAV 为 0 字节。未提交空音频、未使用标题代替转写，未调用 AI 生成。此轮是供应商与提取器的分段诊断，未创建链接资产或纲要，未将 TikHub 设为视频号可用供应商。

### TikHub 官方接口与 SDK 核对

核对 [TikHub OpenAPI V5.3.2](https://api.tikhub.io/openapi.json)、[Python SDK 视频号模块](https://github.com/TikHub/TikHub-API-Python-SDK/blob/main/src/tikhub/resources/wechat_channels_v2.py)及[官方示例](https://github.com/TikHub/TikHub-API-Python-SDK/blob/main/examples/wechat_channels_v2.py)。公开的 12 个视频号接口中未发现直接返回音轨、字幕或转写正文的接口。`fetch_video_detail` 封装作品详情请求，返回媒体信息，SDK 本身不生成可播放文件或 WAV。接口说明提及外部工具，未发现 TikHub 发布的视频号媒体解码 SDK。

`/api/v1/hybrid/video_data` 的说明限定抖音与 TikTok。[下载器模块](https://github.com/TikHub/TikHub-API-Python-SDK/blob/main/src/tikhub/resources/tikhub_downloader.py)的 `redirect_download` 指向下载器软件版本。以上均未提供这条视频的音轨。此次只核对公开资料，未再次请求付费作品详情。若取得获授权的可读原视频，可单独验收音频提取、转写及纲要写入，仍需独立验证分享链接到可读媒体的步骤。

### DataXAPI 微信原样本三轮验证

2026-12-28 20:28:41 至 20:30:16（北京时间），同一台开发机按视频、文章的顺序串行发起请求，轮间等待 20 秒。使用原[视频号分享短链](https://weixin.qq.com/sph/AXwsQHdvu9)和[公众号文章](https://mp.weixin.qq.com/s/LmWJGCLyddA9sAM7arYpag)，每次均指定 `view=full` 和独立幂等键。6 个请求 ID 各不相同，HTTP 200、`code=ok`、`result_status=complete`，供应商均报告 `cached=false` 和 `replayed=false`。没有客户端重试或轮询。耗时从发出请求起算，包含读取并解析响应。费用取自各次响应的 `meta.billing.amount`。

| 接口 | 第 1 轮 | 第 2 轮 | 第 3 轮 | 平均 | 可用结果 | 三轮合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [视频号逐字稿](https://dataxapi.com/zh/apis/wechat_channels/videos/transcript/get/) | 12.565 s | 18.548 s | 9.991 s | 13.701 s | 3/3 | $0.0828 |
| [公众号文章详情](https://dataxapi.com/zh/apis/wechat_mp/articles/get/) | 6.456 s | 3.789 s | 3.081 s | 4.442 s | 3/3 | $0.0600 |

- 视频时长 70.132 秒，逐字稿 333 字符，13 个非空片段从 0.36 秒到 70.09 秒，依次排列、无重叠，拼接后与全文相同。文案、逐字稿及分段数据三轮一致，内容涉及阳光散射与天空颜色。每轮都有 SRT 字段（778 字符）和 `fields_unparsed` 警告。日志未保留该警告的具体字段，未逐字听校。使用的是 DataXAPI 返回的成稿，未测本地音轨提取或 FunASR。
- 公众号三轮标题、纯文本（5,536 字符）和 Markdown（13,657 字符）逐字相同，包含 9 个一级标题和 26 个不同的图片地址。对每个地址读取一次文件头，均为 HTTP 200，25 个 JPEG、1 个 PNG。未逐张检查画面。
- 合计 $0.1428。两条链接在约 95 秒内的重复测试可以验证本次结果一致性，无法据此估计不同作品、时段或长视频的成功率。未修改供应商配置，未创建资产或调用纲要模型。
- 同期 [JustOneAPI 详情](https://api.justoneapi.com/status/api-health/detail?api=%2Fapi%2Fweixin-channels%2Fget-video-basic-info%2Fv1)、[下载](https://api.justoneapi.com/status/api-health/detail?api=%2Fapi%2Fweixin-channels%2Fget-video-download-url%2Fv1)、[公众号](https://api.justoneapi.com/status/api-health/detail?api=%2Fapi%2Fweixin%2Fget-article-detail%2Fv6)的 24 小时成功率分别为 0%、0%、63%。[TikHub 深度健康检查](https://api.tikhub.io/api/v1/health/deep)返回 ok，只反映平台组件状态。[DataXAPI 状态页](https://dataxapi.com/zh/status/)统计可接收调用的时间占比，两项接口页面近 30 天分别为 98.3%、100%。这些口径不能直接排名。两家旧供应商的业务结果沿用上文同样本记录，本轮未重新付费测试。

### DataXAPI 后台接入和转写分流

2026-12-28，在[原视频号链接](https://weixin.qq.com/sph/AXwsQHdvu9)上单独调用一次[媒体接口](https://dataxapi.com/zh/apis/wechat_channels/videos/media/get/)。HTTP 200，实扣 0.0200 美元。相同幂等键重放扣费为零。70 秒的作品返回视频和封面，无单独音轨。将源地址升级到 HTTPS 后，项目下载器拿到 2,317,898 字节。使用本机花火提取器镜像、断网运行、预建空输出文件后，原文件提取退出码为 3，WAV 为 0 字节。临时文件已清理。此测试仅验证原文件直接读取能力。正常导入使用已验证的逐字稿接口，跳过收费媒体探测。

[三平台三轮实测](dataxapi-three-platforms.md)含独立的逐字稿试验，其单价不能直接当作接入后的导入单价。当前代码对抖音、小红书和 B 站只取作品或媒体，沿用内部转写。B 站多 P 需要继续使用能按分集取流的原供应商。

- 后台构建产物搭配本机内存响应，核对了视频号手动切换、回读、其他来源不变和 B 站单 P 限制提示。未切换实际环境。
- [配置集成用例](../../tests/integration/runtime-configuration.test.ts)用隔离的 PostgreSQL 和 Redis 验证凭据就绪、切换、审计、乐观锁和切回。[链接任务用例](../../tests/integration/link-media-recovery.test.ts)验证视频号凭证续查、切换中恢复、单次预留和结算、取消与空稿释放。另三平台各生成一个内部转写子任务，原文使用子任务结果，写入视频资产并排入纲要任务。
- 上述自动化测试使用供应商、媒体转换、存储和转写替身。本轮未调用真实纲要模型。客户端提交与轮询契约不变，无需同步 Apifox。

### 2026-12-28 DataXAPI 五条真实链接完整导入

在独立的本机开发环境（`APP_ENV=development`）从空库应用迁移到 0097，业务 Schema 物理外键数为 0。原开发库停在 0014，保留原状。通过管理端 `PUT /admin/api/v1/link-providers/:source` 切换五个来源，回读和审计记录均确认选中 DataXAPI。任务结束后再次查询配置，版本为 7。此次切换只作用于联调库。

使用 Fastify 注入请求提交原链接，通过 PostgreSQL、Redis、BullMQ、Scheduler 和 Worker 执行任务。按 App 的 `CDContentAssetRepository` 调用路径轮询导入结果，再分别读取资产详情、`parts/raw` 与 `parts/outline`。5 个导入任务、3 个转写任务、5 个纲要任务均成功。每条链接生成一份可读的 link 资产，资产原文和纲要与导入结果、数据库正文逐字一致，纲要还与模型输出一致。

| 原链接 | 获取正文的方式 | 资产原文字符数 | 纲要字符数 | DataXAPI 费用（美元） |
| --- | --- | ---: | ---: | ---: |
| [视频号](https://weixin.qq.com/sph/AXwsQHdvu9) | 70.132 秒，DataXAPI 直接返回 13 段逐字稿 | 333 | 635 | 0.0276 |
| [公众号](https://mp.weixin.qq.com/s/LmWJGCLyddA9sAM7arYpag) | 文章 Markdown，26 张不同的配图全部送入模型 | 13,657 | 5,461 | 0.0200 |
| [抖音](https://www.douyin.com/video/7721651154601446694) | 提取 89.188 秒音频，FunASR 转写 | 417 | 970 | 0.0020 |
| [小红书](https://www.xiaohongshu.com/explore/6b043504000000001f016668) | 提取 92.648 秒音频，FunASR 转写 | 406 | 1,177 | 0.0400 |
| [B 站单 P](https://www.bilibili.com/video/BV1CzUWzCEGP) | 公开目录确认仅一 P，CID 44611995254。独立音轨 58.432 秒，FunASR 转写 243 字符，另含分 P 标题 | 280 | 523 | 0.0020 |

DataXAPI 六次响应均为 `complete`，没有缓存命中或幂等重放。`meta.billing.amount` 合计 0.0916 美元。小红书原链接缺少视频类型参数，笔记详情未给出视频地址，追加一次视频详情，两次各 0.0200 美元。只有视频号访问逐字稿接口。没有调用 JustOneAPI 或 TikHub。

三个视频从真实 CDN 取得媒体，项目原生提取器在断网容器内生成 16 kHz 单声道 PCM16 WAV，逐个核对输出与转写上传的文件摘要。固定节点默认检查 GPU，本机另接 CPU 算力适配器，在同一队列续跑等待中的任务。每条音频均由本机 FunASR Paraformer ONNX CPU 实际识别一次，签名回调均返回 204。协议适配将每份全文按实际音频时长封装为单段，未验收逐词时间戳、说话人或部署环境的算力调度。

本地对象存储替身承接临时文件。通过本机 Agent 协议适配器将模板和实际图文送给 DeepSeek Flash，5 次生成共 19,048 tokens。模型费用未计入 DataXAPI 金额。未调用部署版花火 Agent 和云端 OSS。此次仅验证后端工作流和结果一致性，未做逐句听校。小红书上次三轮逐字稿中的“光滑无毛刺”本轮识别为“芳华无毛事”，纲要将其误作品牌名。B 站的“水伺服”也出现同音识别差异。
