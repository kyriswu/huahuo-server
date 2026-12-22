# 创作页外部链接导入

合并至 test 后，链接提取与纲要迁移分别为 0010、0011。下文的历史验收记录沿用 liuyucheng 当时的编号 0007、0008。

## HTTP 契约

创作页用现有鉴权和 `X-Idempotency-Key` 调用 `POST /api/v1/link-extractions`，请求体为 `{"url":"https://mp.weixin.qq.com/s/example","thoughts":"提取文章开头两句"}`。thoughts 为选填字符串，最多 1000 字符。省略、空串或纯空白均使用已发布的 smart_outline；有内容时按用户要求整理。HTTP 202 的 `data.taskId` 标识已持久化的任务。无效 URL 或未支持域名在受理前返回 400。

`GET /api/v1/link-extractions/{taskId}` 使用同一账号的登录态。处理中返回 HTTP 200 和 `data.state`；成功后从 `data.result` 读取 title、platform、contentType、markdown、contentAssetId，失败后从 `data.error` 读取 code、userMessage、retryable。终态为 succeeded、failed 或 cancelled。其它用户、非链接任务或不可见的结果资产返回 404。创作页保存 taskId，断线后继续查询。

原文入库后，导入任务即为 succeeded，原文 Markdown 可直接使用。新导入的 `result.outline` 包含独立的 `taskId` 和 `state`，继续轮询同一查询接口至纲要终态。成功时 `outline.markdown` 为本次任务生成的纲要，当前选择以资产详情为准；失败时读取 `outline.error.code` 和 `retryable`。允许重试时，携带用户凭据和新的幂等键调用 `POST /api/v1/tasks/{纲要任务ID}/retry`，请求体为 `{"stage":"runtime"}`。原文无需重复导入。历史成功任务没有 `result.outline`。

新导入的小红书纯图笔记在正文为空或只有话题标签时，先保存原帖和图片，再由纲要任务按原帖顺序逐张调用「图片解读」。智能纲要使用图片解读返回的文字。有可读配文的笔记沿用文本纲要流程。已有导入记录不补跑。

Worker 仅从小红书图片 CDN 下载图片，每张最多 20 MiB，支持 JPEG、PNG、WebP 和 GIF。临时转存 OSS 后向 Agent 提交签名地址，解读结束后由现有临时上传清理器回收。图片解读失败时，`result.outline.error.code` 为 `LINK_IMAGE_INTERPRETATION_FAILED`，原帖仍可查看。图片解读服务未配置时返回 `LINK_IMAGE_INTERPRETATION_UNAVAILABLE`。如果图片已解读完毕，纲要模型重试会复用同一份文字。

手动调用 `POST /api/v1/ai-template-runs` 整理这类笔记时，使用当前原文版本的图片解读结果。解读正文尚未可用时返回 `400 AI_TEMPLATE_SOURCE_INVALID`，无需向模型提交只有图片链接的 Markdown。编辑原文后按新原文生成。集成用例核对手动接口发给 Agent 的实际正文、解读前的响应及原文编辑后的版本校验。

图片解读只作为纲要的输入，内容页继续读取导入时的原帖正文。解读文字装不下单条任务输入时，任务按顺序分段保存，自动生成、失败重试和手动生成使用同一份文字。集成用例覆盖九张图的长文本、跨分段的 Unicode 字符，以及两个生成入口实际发送给 Agent 的完整文本。

本地隔离验收使用真实 Server、Worker、PostgreSQL 和 Redis，以及小红书元数据、下载、OSS 和 Agent 测试替身。覆盖原图顺序、仅话题标签、有配文、历史任务、纲要重试、无效图片和临时对象清理。单元和接口契约共 1,427 项、集成 608 项通过。[链接导入用例](../../tests/integration/content-assets.test.ts)

ai 队列的 Worker 校验原会话后，通过共享的 HUAHUO_AGENT_BASE_URL 调用手动纲要使用的 Agent 接口。生成固定原文版本和已发布模板，输入上限沿用现有纲要服务的 50,000 个 UTF-16 码元。写回时校验原文及初始纲要的版本，原文版本变更时任务结束为 AI_TEMPLATE_SOURCE_CHANGED。仅纲要被修改时保留成功结果和用户当前选择。旧导入任务可以继续保存原文。缺少原鉴权方式的纲要任务返回 AUTH_SESSION_EXPIRED，由用户登录后重试。Agent 的执行结果未知时，Worker 保留原文并停止重试。

按完整 hostname 在本地识别平台。四个来源默认使用 JustOneAPI，可在后台逐个切换到 TikHub。[供应商选型、在途请求与分 P 恢复验收](../link-resolution.md)记录了切换边界及两家供应商的差异。Worker 按路径提取作品 ID。对 xhslink.cn、xhslink.com、www.xhslink.com、v.douyin.com 和 b23.tv，只读短链首个跳转响应的 Location。同平台长链含 ID 时直接请求详情。没有取得 ID 时仅使用已选供应商支持的分享解析，TikHub 的 B 站路径要求先取得 BV 号。跨平台或未收录目标停止处理。仅 Worker 读取所选供应商的 JUSTONE_API_TOKEN 或 TIKHUB_API_TOKEN，缺少令牌时任务记录 LINK_PROVIDER_UNAVAILABLE。下表记录默认供应商的行为。设计与后续确认见[评审稿](https://r1mn4zjib7v.feishu.cn/docx/ZIL2dB2ICoSstVxv6CQcCCCCnMc)。

| 来源 | 当前行为 | 联调关注点 |
| --- | --- | --- |
| 小红书 | V1 提取笔记与有序图片。视频缺少直链时用 V6 查同一笔记的 MP4 媒体地址 | 需供应商返回可访问且有 AAC 音轨的媒体。[笔记详情](https://docs.justoneapi.com/zh/api/xiaohongshu-rednote/note-details-v1) |
| 抖音 | 普通视频优先取供应商明确标为 MP4 且声明体积较小的一档。作者关闭下载时仅尝试播放地址，缺少有效播放地址时返回 `LINK_MEDIA_URL_UNAVAILABLE`。私密或禁止访问的作品返回 `LINK_PRIVATE`。图集沿用图片导入 | 同作品的不同版本可共用资源标识；按文件摘要和实际地址去重。[视频详情](https://docs.justoneapi.com/zh/api/douyin-tiktok-china/video-details-v2) |
| 哔哩哔哩 | 公开免费视频关闭下载时仍尝试提取。逐 P 核对稿件、当前 CID 与页码，优先使用 DASH 独立音轨，可使用对应分 P 的完整媒体文件 | 多 P 缺少任一集的地址时在转写前返回 `LINK_PART_MEDIA_UNAVAILABLE`；单 P 缺地址返回 `LINK_MEDIA_URL_UNAVAILABLE`。[视频详情](https://docs.justoneapi.com/zh/api/bilibili/video-details-v2) |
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
