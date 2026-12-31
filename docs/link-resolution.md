# 第三方链接解析与手动切换 · 第一期技术方案

**资产导入和原文访问按内容来源分别指定供应商。** 例如小红书可由 DataXAPI 导入内容，另由 TikHub 获取原文地址。健康状态供各调用方参考，公共客户端不会据此跳过接口。资产导入与原文访问沿用各自的供应商选择。采集也在[三方平台配置](acceptance/data-providers.md)中独立设置，只有采集可显式选用备用详情。

## 1. 模块边界

[Worker](../src/apps/worker-services.ts) 通过工厂创建解析器。在 `src/integrations/link-resolution/` 内集中注册和创建适配器，复用 [LinkExtractor、LinkProvider 和 ResolvedLink](../src/lib/link-extraction/index.ts#L83)。业务层传入链接、取消信号和本次任务的转写上下文，获取包含来源、标题、有序图文或媒体节点及纯图片标记的统一结果。

```ts
const clients = createProviderClients(config, fetch, providerStatus.health);
const extractor = createLinkExtractor(config, providerStatus.record, fetch, clients);
const result = await extractor.resolve(url, signal);
```

- 模块负责来源识别、按配置找到唯一供应商、调用其接口、校验访问状态和转换结果。一次解析所需的短链转换、详情和补查均由同一家完成。
- 任务调度、下载、转写、计费、资产创建和纲要仍由原业务模块处理。小宇宙保持直读，花火保持预留路径。客户端提交、轮询、任务 ID 和错误契约不变。

## 2. 供应商接入与执行规则

资产导入时，抖音、小红书、B 站、微信公众号和微信视频号的初始配置均为 `justone`。五个来源均可选择 DataXAPI，视频号之外的四个来源也可选 TikHub。新增供应商后，原配置保持不变。原文访问有[独立的适配器和选项](acceptance/external-links.md#供应商独立配置)。

1. 新供应商在接口目录声明唯一 ID、显示名称、支持的来源和所用接口，实现 `resolve`。在工厂注册适配器、配置 Worker 凭据并补齐契约测试。在公共客户端补充供应商协议即可接入被动检查，公开状态报告按需接入。详见[单接口技术健康](acceptance/data-providers.md#单接口技术健康)。
2. Worker 在每次任务执行开始时读取当前配置快照。已开始的解析继续使用原供应商。保存后新开始的执行，包括排队任务、后续重试和恢复执行，使用新配置，无需重启。正在转写的任务不会因保存而重新发起。
3. 沿用[现有 60 秒详情解析预算与任务重试策略](../src/modules/content-assets/link-import.ts#L107)。超时、限流、余额不足、凭据失效或服务故障时返回对应的现有错误。若管理员未改配置，重试仍用同一家。已选供应商被停用、移除或缺少配置时，明确报告不可用，不能静默改用 JustOneAPI。
4. 只有完成适配、启用且具备所需凭据的来源才显示对应选项。生产环境不展示测试替身。

### 2.1 切换期间的请求

以管理员将抖音从 JustOneAPI 切到 TikHub 为例。生效边界是 [Worker 每轮执行加载的配置快照](../src/modules/tasks/queue.ts#L150)。[RuntimeSettings.run](../src/modules/runtime-settings/service.ts) 用异步上下文隔离并发执行，配置保存与供应商 HTTP 请求互不等待。

| 切换时的状态 | 处理方式 |
|---|---|
| 本轮已读到旧配置，正在展开短链、获取详情或补查 | 继续使用 JustOneAPI，本轮不取消、不重发。即使 TikHub 已处理后来的请求，旧结果仍可凭有效任务租约提交 |
| 正在排队，尚未读取配置 | 下一次读取已提交的新版本后使用 TikHub |
| 旧请求超时或失败 | 由原任务策略决定是否安排重试。重试是一次新的执行，读取届时的配置。一次超时不能证明供应商没有扣费 |
| 正在下载、转写或等待回调 | 保留原任务、音频和子任务，配置变更本身不会触发重做。后续确需重新解析时才读取该轮选定的供应商 |
| 重新解析分 P 视频 | 校验来源、节点总数、顺序及每个媒体节点的原生 ID 和格式。目录不一致时返回 `LINK_ACCESS_UNKNOWN`，不继续转写。已完成的分段沿用现有转写结果 |

切换后应保留旧凭据至在途请求结束。切换配置不会撤销外部请求。旧 Worker 失去租约时，[任务完成事务](../src/modules/tasks/engine.ts#L146)拒绝写入过期结果。

### 2.2 TikHub 对接清单

Worker 从 `TIKHUB_API_TOKEN` 读取 Bearer 凭据，仅发送至 `https://api.tikhub.io`。以下路径均以 `/api/v1/` 开头。[适配器](../src/integrations/tikhub.ts)与 JustOneAPI 共享本地首跳、来源 ID 校验和内容转换。首跳不传供应商凭据。请求超时、响应过大或业务码异常不会触发跨供应商调用。

下表按业务用途对应。JustOneAPI 一栏省略 `/api/` 前缀。小红书视频已用真实分享短链验证，其他场景主要依据文档、[项目转换逻辑](../src/integrations/platform-content/normalize.ts)和模拟响应。

| TikHub 官方接口 | 对应 JustOneAPI 接口 | 选择依据与满足程度 |
|---|---|---|
| [GET douyin/web/fetch_one_video](https://docs.tikhub.io/186826141e0) | `douyin/get-video-detail/v2` | 能按 `aweme_id` 取作品，项目不需要商户等锚点。普通视频、图集已用替身验证。需实测图集格式、播放地址和受限返回，HTTP 200 仍须核对 `filter_detail` 和作品 ID |
| [GET douyin/web/fetch_one_video_by_share_url](https://docs.tikhub.io/257556744e0) | `douyin/share-url-transfer/v1` + `douyin/get-video-detail/v2` | 可用分享链接一次取详情。仅在合法短链首跳没有 ID 时传 `share_url`，不在详情失败后重复请求 |
| [GET xiaohongshu/web_v3/fetch_note_detail](https://docs.tikhub.io/438852168e0) | `xiaohongshu/share-url-transfer/v1`、`xiaohongshu/get-note-detail/v1` 和 `/v6` | 短链传 `share_text` 保留分享凭据，首跳取得的 ID 用于核验。长链传 `note_id` 和链接中已有的 `xsec_token`。从同一次响应的 `items[].note_card` 读取有序图片或视频流，校验笔记 ID，无需视频补查。缺少分享凭据的长链可能受限 |
| [GET bilibili/web/fetch_one_video](https://docs.tikhub.io/219522636e0) | `bilibili/get-video-detail/v2` 的详情部分 | 按 `bv_id` 取作品，要求访问标志和分 P 目录齐全。**部分覆盖**。此接口不能替代 `bilibili/share-url-transfer/v1`，b23.tv 本地首跳未取得 BV 号时停止 |
| [GET bilibili/web/fetch_video_playurl](https://docs.tikhub.io/219522637e0) | `bilibili/get-video-detail/v2` 的播放信息部分 | 按 `bv_id` 和当前分段 `cid` 取流，优先 AAC 音轨。每轮刷新一个分 P 需一次详情加一次取流。需实测分 P 的媒体可下载性、编码与调用成本 |
| [POST wechat_mp/v2/fetch_article_detail_h5](https://docs.tikhub.io/511928397e0) | `weixin/get-article-detail/v6` | 发送 `url` 和 `raw=false`。H5 版提供正文 HTML，适合保留图文顺序，缺少完整正文时拒绝用摘要代替。纯视频、混排播放器和付费试读仍需实测 |

在接入环境中给所有处理 content 队列的 Worker 配置相同凭据，更新 Worker 后确认候选可用。健康展示只证明后台收到了配置和状态报告，不能证明 Token 有效或余额充足。仅在所有角色均已部署新版本后保存非默认选择。若需回退旧版本，先手动切回 JustOneAPI 并确认非默认键已清除。

### 2.3 DataXAPI

在处理 `extraction` 队列的 Worker 配置 `DATAXAPI_KEY`。相关角色都升级后，由超级管理员在「配置 → 三方平台配置」按来源手动切换。已受理的视频号转写沿用原平台直到结束，切换后应保留旧凭据直至在途任务完成。后台读取 Worker 上报的候选和最近调用结果，提供[官方状态](https://dataxapi.com/zh/status/)入口，不额外发起付费探测。外部世界采集配置独立。

| 来源 | DataXAPI 接口 | 处理方式 |
| --- | --- | --- |
| 微信视频号 | [逐字稿](https://dataxapi.com/zh/apis/wechat_channels/videos/transcript/get/) | 仅支持 `weixin.qq.com/sph/`。直接使用完整正文，保留视频类型，跳过媒体下载和 FunASR |
| 微信公众号 | [文章详情](https://dataxapi.com/zh/apis/wechat_mp/articles/get/) | 优先保存 Markdown 图文，缺失时使用正文。拒绝纯音视频、已知试读或不完整结果 |
| 抖音 | [作品详情](https://dataxapi.com/zh/apis/douyin/videos/get/) | 图集保序，视频取 `ext.video_url` |
| 小红书 | [笔记详情](https://dataxapi.com/zh/apis/xiaohongshu/notes/get/)、[视频详情](https://dataxapi.com/zh/apis/xiaohongshu/videos/get/) | 带 `type=video` 直接查视频。其他链接先查笔记，确认视频且缺地址时才补查同一篇视频。补查有独立详情费用 |
| B 站 | [媒体文件](https://dataxapi.com/zh/apis/bilibili/videos/media/get/) | 先用 B 站公开目录核验访问权限、单 P 和 CID。只取对应音轨。指定后续分集或多 P 稿件停止导入，需要分 P 时保留原供应商 |

[适配器](../src/integrations/dataxapi.ts)使用固定 HTTPS 地址和 `view=full`，限制响应大小、超时及单次价格。抖音、小红书、B 站的视频使用现有 FunASR 工作流及其算力调度规则。这三类来源均未注册 DataXAPI 转写接口。

[视频号转写续查](../src/modules/content-assets/link-transcript.ts)在首次请求前固定供应商，按提交时的 `FUNASR_TASK_CREDITS` 预留一次积分。收到 `processing` 后保存任务凭证和轮次，按建议间隔重新排队，下一轮只带 `job` 取稿。同一步重试使用相同幂等键，最多 240 轮或 23 小时。按[供应商计费规则](https://dataxapi.com/zh/docs/billing/)设置视频号两小时的价格上限。原文、纲要任务与积分结算同事务提交，终态失败或取消释放预留。供应商账单与用户积分独立。无新增表或客户端字段。

## 3. 后台「三方平台配置」

在[后台导航](../admin-ui/src/console.tsx)的「配置」分类下增加独立菜单「三方平台配置」，与「运行配置」「AI 模板配置」同级。桌面端和移动端均可进入。打开「采集计划」设置时间、数量和主题，打开「业务配置」选择各模块的供应商。

### 3.1 按内容来源手动切换

每个来源一行，「内容采集」列设置搜索、详情、备用详情及独立取流。「链接解析（资产导入）」和「链接管理（原文访问）」分别显示当前供应商、最近调用和「手动切换」按钮。最近调用保留当时的供应商名称。没有其他已配置的候选时按钮置灰。无需供应商或尚不支持的原文访问方式只显示说明。

1. 点击「手动切换」，弹窗显示内容来源、当前供应商和可选目标。健康信息可辅助判断，缺少官方健康接口不影响选择。
2. 选择目标后明确确认范围。例如「将抖音从 JustOneAPI 切换至 TikHub？后续抖音解析将只使用 TikHub，其他来源不变。如需切回，请再次手动切换。」
3. 确认保存后回读并显示生效配置。取消或保存失败时保留原值。切回时使用同一按钮重新选择 JustOneAPI。每次只改一个来源。

### 3.2 接口健康展示

按供应商和内容来源分组，显示接口用途、路径及版本、官方健康状态、官方检查时间、最近一次实际调用结果及时间。切换后仍保留 JustOneAPI 的健康信息，方便管理员判断何时切回。以下为[统一接口目录](../src/integrations/data-providers/catalog.ts)中 JustOneAPI 用于导入的 10 个 GET 路径。另有 3 个采集搜索接口接入同一健康检查。

| 内容来源 | 接口用途 | 路径 | 调用条件 |
|---|---|---|---|
| 抖音 | 分享链接转换 | `/api/douyin/share-url-transfer/v1` | 本地未取得作品 ID |
| 抖音 | 作品详情 | `/api/douyin/get-video-detail/v2` | 取得作品 ID 后 |
| 小红书 | 分享链接转换 | `/api/xiaohongshu/share-url-transfer/v1` | 本地未取得笔记 ID |
| 小红书 | 笔记详情 | `/api/xiaohongshu/get-note-detail/v1` | 取得笔记 ID 后 |
| 小红书 | 视频详情补查 | `/api/xiaohongshu/get-note-detail/v6` | V1 视频缺少可用直链 |
| B 站 | 分享链接转换 | `/api/bilibili/share-url-transfer/v1` | 本地未取得 BV 号 |
| B 站 | 视频详情 | `/api/bilibili/get-video-detail/v2` | 取得 BV 号后 |
| 微信视频号 | 作品详情 | `/api/weixin-channels/get-video-basic-info/v1` | 分享链接获取作品 ID |
| 微信视频号 | 视频下载地址 | `/api/weixin-channels/get-video-download-url/v1` | 获取临时媒体地址 |
| 微信公众号 | 文章详情 | `/api/weixin/get-article-detail/v6` | 解析公众号文章 |

- JustOneAPI 官方状态显示「健康、可用、少量可用、基本不可用、暂无数据」。检查未启用、采集失败或数据过期时明确标注。通过无需业务凭据的 `GET /status/api-health/detail?api=接口路径` 获取官方等级。参见[官方抖音详情文档](https://docs.justoneapi.com/zh/api/douyin-tiktok-china/video-details-v2)。
- TikHub 每轮只调用一次[官方深度检查](https://docs.tikhub.io/494130454e0) `GET /api/v1/health/deep`。它覆盖平台及 MySQL、Redis 等依赖，[基础存活检查](https://docs.tikhub.io/237673542e0)仅判断服务器是否响应，因此不重复调用。后台单独展示平台状态，`ok` 对应「健康」，`degraded` 对应「服务降级」，超时、非成功响应和格式异常显示「检查失败」。只缓存等级及时间，不保存底层资源信息。
- DataXAPI 从 `GET /v1/catalog/status` 读取各能力的实时状态。TikHub 的单接口状态依赖真实请求。三家的技术状态与业务结果分开展示。拿不到媒体地址不判接口故障。
- [维护队列](../src/modules/tasks/publisher.ts)每分钟刷新官方状态。调用方可自行查询共享状态。公共客户端执行指定请求后自动上报技术结果，不依赖健康缓存决定是否发送。详见[判断和恢复条件](acceptance/data-providers.md#单接口技术健康)。

### 3.3 配置保存与权限

- 管理端查询汇总当前配置版本、各来源已选供应商、已配置候选和接口状态。Worker 提供脱敏的配置就绪信息，Admin 不接触供应商凭据。无法确认候选配置时保留原选择并提示原因。
- 复用[运行配置注册表](../src/modules/runtime-settings/registry.ts)和[保存事务](../src/modules/runtime-settings/service.ts)，按业务和来源持久化供应商 ID。采集用 `collectionProvider.<来源>`，导入用 `linkProvider.<来源>`，原文用 `externalLinkProvider.<来源>`。重启后保留，不新增配置表。写入新键前确保各运行角色均能识别。修改入口仅放在「三方平台配置」。
- 沿用[管理端鉴权和 CSRF 校验](../src/modules/admin/routes.ts#L148)。运营管理员只读，超级管理员可切换。服务端校验目标已注册、已启用、支持该来源且配置就绪。旧版本提交返回 409 并提示刷新。成功操作记录操作者、时间、来源、切换前后值和版本。

## 4. 第一期验收

| 场景 | 通过条件 |
|---|---|
| 原有功能 | 抖音图集、小红书纯图片、B 站分 P、微信公众号和小宇宙保持原结果与访问限制 |
| 接入新供应商 | 注册后不改变任何现有选择。仅支持的来源出现新选项。没有候选时按钮置灰 |
| 手动切换 | 只将抖音从 A 切到 B。执行中的请求不受影响，后续抖音解析只调用 B，其他来源不变。重启后仍用 B，手动切回后只用 A |
| 故障与恢复 | B 连续返回 503、超时或官方报告异常时，A 的业务调用次数始终为零。B 恢复后配置不变。另测初始选择 A 故障时同样不会调用 B |
| 健康展示 | JustOneAPI 10 个接口分别展示官方和实际调用结果。TikHub 展示一个官方平台状态和 6 个接口最近调用。覆盖报告过期、缓存异常和暂无调用。页面刷新不发起第三方请求 |
| 管理权限与并发 | 拒绝越权、未知目标、不支持的来源及旧版本写入。取消不改变配置。成功切换与切回均有审计记录 |
| 任务恢复 | 沿用[媒体节点校验](../src/modules/content-assets/link-media.ts#L115)，切换后来源、节点位置、平台原生 ID 和格式须与快照一致。无法确认时停止，避免重复创建资产、转写或计费 |

### 2026-12-14 本地验证

- 类型检查、Lint 和管理端构建通过。单元与契约测试 1,621 项通过，包含 [TikHub 适配和健康展示](../tests/unit/tikhub.test.ts)。管理端使用本地模拟响应核对菜单、接口列表和单来源切换。
- 使用隔离 PostgreSQL 和 Redis 按 CI 分组运行，`rest` 672 项通过、10 项跳过，`funasr` 43 项通过。早期合并运行时发现默认配置持久化兼容问题，已修复。另有录音测试与 FunASR 测试共用数据库时发生分配唯一约束冲突，分组使用独立库后通过。
- [并发配置测试](../tests/integration/runtime-configuration.test.ts)挂起旧请求后切换，验证新请求失败时不会改投旧供应商，旧请求仍能完成。[媒体恢复测试](../tests/integration/link-media-recovery.test.ts)覆盖分 P 目录一致时继续、不一致时停止及已完成转写复用。
- 核对了 JustOneAPI 的 8 个公开健康报告，匿名访问 TikHub 官方深度检查获得 HTTP 200 和 `status=ok`。首次验收的业务请求使用测试替身。
- 小红书视频授权实测中，项目样例和故障短链使用 App V2 通用接口传笔记 ID 均返回 HTTP 400，错误正文未说明具体原因。改用 Web V3 传分享短链后均返回 HTTP 200，笔记 ID 与首跳一致。故障样本经项目下载器完整下载 45,498,536 字节，本地音频提取器生成约 207.4 秒的 16 kHz 单声道 WAV。未调用真实 OSS、语音转写或纲要服务。图文仅验证模拟响应。
- 修复后 1,626 项单元及契约测试和 48 项相关集成测试通过。[小红书视频恢复用例](../tests/integration/link-media-recovery.test.ts)使用隔离 PostgreSQL 和 Redis，模拟供应商、音频转换、OSS 和转写结果，确认任务恢复后写入视频资产与转写正文，未重复请求详情或提取音频。

## 5. 范围限制

第一期仅支持按来源手动切换。排除自动切换、自动切回、熔断、恢复试探、优先级与权重调度。暂不提供全局批量切换、按接口混用供应商或后台录入凭据。
