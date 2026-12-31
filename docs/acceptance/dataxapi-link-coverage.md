# DataXAPI 链接导入覆盖评估

2026-12-28。范围为客户端粘贴链接后，从 `POST /api/v1/link-extractions` 到资产原文和 AI 纲要的流程。初次文档评估未调用新的付费接口。外部世界的定时采集与搜索不在本次范围。

后续[抖音、小红书、B 站三轮实测](dataxapi-three-platforms.md)共扣 0.2486 美元。普通图文和视频 15 次均有可读结果。B 站两条多 P 稿件的 P2 逐字稿和独立音轨均未正确取得，保留现有分 P 流程。未切换运行配置。

## 能否全部切换

建议先验证视频号短链和公众号图文，暂不撤掉现有供应商。即便只考虑当前走第三方的五个来源，B 站多 P 仍有明确缺口。域名、链接路径和归属校验继续由[服务端入口](../../src/lib/link-extraction/index.ts)处理。App 的 `cd_paste_asset_link_sheet.dart` 从粘贴文字中提取 URL，目前平台提示未列视频号。

[此前两条微信样本](link-extraction.md#dataxapi-微信原样本三轮验证)在约 95 秒内各请求 3 次，6 次均返回可用内容，合计 0.1428 美元。视频号 3 次均有 `fields_unparsed` 警告，实测分段与正文一致，未逐字听校。此次复核的接口页中，视频号逐字稿近 30 天可用率为 98.3%，公众号详情、抖音详情及逐字稿、小红书笔记详情及逐字稿、B 站详情及逐字稿均为 100%。[官方统计口径](https://dataxapi.com/zh/status/)只衡量有线路接单的时间。尚无跨时段、跨作品的成功率或通过 DataXAPI 生成资产及纲要的端到端证据。

## 逐来源核对

| 来源 | 可用能力与价格（美元） | 切换条件 |
| --- | --- | --- |
| 视频号 | [逐字稿](https://dataxapi.com/zh/apis/wechat_channels/videos/transcript/get/)接受 `weixin.qq.com/sph/` 分享链接，返回全文、时间段和作品信息。基础 0.0200，原 70 秒样本实扣 0.0276 | 先试分享短链。文档未承诺支持目前识别的 `channels.weixin.qq.com` 预览页、二维码页和网页分享页。不同 ID 不能直接混用。 |
| 公众号 | [文章详情](https://dataxapi.com/zh/apis/wechat_mp/articles/get/)支持长短链，每次 0.0200。用 `view=full` 取 `ext.markdown` 保留图文顺序 | 验证原图读取与纲要模型输入。能识别纯视频、音频类型，未见相应媒体正文接口。须验证付费试读及混排视频，不把标题、封面或摘要当全文。 |
| 抖音 | [详情](https://dataxapi.com/zh/apis/douyin/videos/get/)支持短链，完整档含图集 JPEG 或视频地址，每次 0.0020。[逐字稿](https://dataxapi.com/zh/apis/douyin/videos/transcript/get/)基础 0.0020 | 测试图集顺序、无配文、视频、`/note/` 和 `/slides/`。选择详情加现有转写，或供应商转写。先查详情再转写是两次调用。 |
| 小红书 | [笔记详情](https://dataxapi.com/zh/apis/xiaohongshu/notes/get/)提供正文及图片。[视频详情](https://dataxapi.com/zh/apis/xiaohongshu/videos/get/)提供媒体和可用字幕。[逐字稿](https://dataxapi.com/zh/apis/xiaohongshu/videos/transcript/get/)优先使用字幕。各基础 0.0200 | 文档列出 `xhslink.com`、长链及含 `xsec_token` 的链接，未明确 `xhslink.cn`。验证[本地短链解析](../../src/integrations/platform-content/work-id.ts)、图文与视频分流、原图可读性。 |
| B 站 | [详情](https://dataxapi.com/zh/apis/bilibili/videos/get/)每次 0.0020，有总 P 数和首 P 的 CID。[媒体](https://dataxapi.com/zh/apis/bilibili/videos/media/get/)每次 0.0020，提供独立音轨。[逐字稿](https://dataxapi.com/zh/apis/bilibili/videos/transcript/get/)基础 0.0040，只转第一 P | [公开参数](https://dataxapi.com/openapi.json)未提供逐 P 选择或完整 CID 目录。现有[分 P 校验](../../src/integrations/platform-content/normalize.ts)还检查付费、预览和页序。保留现有路径，禁止仅凭第一 P 标为全部完成。 |
| 小宇宙 | [目录](https://dataxapi.com/zh/apis/)未列专用单集或播客转写接口 | 保留[当前单集解析](../../src/integrations/xiaoyuzhou.ts)，只导入可确认的免费公开音频。网页正文不能代替单集转写。 |
| 花火 App | [当前工厂](../../src/integrations/link-resolution/index.ts)只预留自有分享域名，未接入分享解析 | 由花火服务端校验权限，不把内部分享凭证传给外部平台。 |

## 接入验收条件

1. [逐字稿任务](https://dataxapi.com/zh/apis/wechat_channels/videos/transcript/get/)对需要识别语音的内容按分钟向上取整，每分钟另计 0.0038 美元。超过 5 分钟或短视频未及时完成时返回 `job`，凭证有效 24 小时，超过 2 小时不支持。保存任务凭证、按返回间隔续查，重启后继续原任务。当前[元数据解析](../../src/modules/content-assets/link-import.ts)单次超时 60 秒，不能在其中阻塞等待整段转写。
2. 已有逐字稿须保留视频类型并写入原文，避免被归为文章或再次触发[本地转写](../../src/modules/content-assets/link-media.ts)。验证积分只结算一次、取消及失败处理、幂等重试、资产与纲要回读。供应商收费与用户积分单独核对。
3. 按[计费规则](https://dataxapi.com/zh/docs/billing/)为同一请求重试复用幂等键，设置单次费用上限。按[账户限流](https://dataxapi.com/zh/docs/rate-limits/)协调 Worker 并发，覆盖 429、超时和部分字段缺失。不能证实完整性或访问权限时停止入库。
4. 先用不同作者、长短内容、正常与受限链接跨时段验证，按平台和内容形态统计首次成功、重试后成功、耗时、单份资产成本和完整入库比例。保留按来源手动回切，避免失败时重复付费。
