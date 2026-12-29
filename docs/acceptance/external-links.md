# 统一原文链接管理

2026-12-29，服务端和管理后台本地验收。旧资产按需处理，无历史回填。App 尚未接入。

## 点击原文

```mermaid
flowchart TD
  A[点击原文] --> B{登录且可读取这篇资讯或资产}
  B -- 否 --> X[未登录返回 401<br/>无权读取显示无法访问]
  B -- 是 --> C{有已核验的地址}
  C -- 是 --> D{服务端 HTTP 检测}
  D -- 同一作品可读 --> H[复核当前访问者权限]
  D -- 两次确认短链映射丢失 --> E[合并并发请求]
  D -- 其他情况 --> N[原文暂时无法访问<br/>保留已有记录]
  C -- 否，首次获取 --> E
  E --> F{有本地可用的候选地址}
  F -- 有 --> G{HTTP 核对正文、作品 ID 和分 P}
  F -- 无 --> W[Worker 只读取该来源的原文访问供应商]
  W -- 最多查询一次 --> G
  W -- 无能力或无结果 --> N
  G -- 失败 --> N
  G -- 通过 --> I[复核权限后写入<br/>并发冲突时重验胜出的地址]
  I --> H
  H -- 有权 --> J[302 在 WebView 打开]
  H -- 无权 --> X
```

首次获取与失效刷新共用[同一流程](../../src/modules/external-links/service.ts)。已验证链接能打开时直接复用，数据库不写入。查不到新地址、返回原地址、跳到其他作品或正文无法核实时均不覆盖。没有按天数推断失效的规则。

## 接入方式

[新增入口](../../src/modules/external-links/routes.ts)为 `GET /api/v1/links/open`。请求需通过现有用户鉴权，禁止提交第三方 URL、标题、供应商或幂等键。

| 点击位置 | 查询参数 | 读取条件 |
| --- | --- | --- |
| 关注资讯 | `sourceType=article&sourceId=123` | 与当前账号信息流资格一致 |
| 领域资讯 | `sourceType=article&sourceId=123&topicId=<二级主题 UUID>` | 仍属该领域，满足资讯可见条件 |
| 已保存的资讯或导入的链接资产 | `sourceType=asset&sourceId=<资产 UUID>` | 归本人且有效。已保存资讯可超出推荐窗口，仍核验撤回状态和内容版本 |

- App 只在用户点击时请求。可用现有鉴权网络客户端禁止自动重定向，收到 302 后仅用 `Location` 打开 WebView，避免将花火凭据传给第三方。不要长期保存跳转结果。也可在已具有花火登录态的 WebView 内直接访问入口。
- 成功 302 和统一提示页 200 HTML 均设置 `Cache-Control: no-store` 和 `Referrer-Policy: no-referrer`。不可访问时显示「原文暂时无法访问」，不回退到原始地址。参数结构错误返回 400，未授权返回 401，服务配置不可用可返回 503。未注册 HEAD 跳转。
- 现有资产和资讯的 `sourceUrl` 保持原义。历史资讯已保存时传资产 ID。当前 [App 核对记录](../app-reference.md) 中的直接打开路径还不会经过此入口。App 无需判断页面是否过期。

## 平台与供应商

[服务端探测](../../src/modules/external-links/probe.ts)只请求受支持的 HTTPS 主机和作品路径，逐跳复核域名及连接地址。匿名 GET 最多跟随 5 次跳转，单轮限 8 秒和 8 MiB，不执行第三方脚本。HTTP 200 本身不证明原文可读。

| 内容平台 | 首次尝试 | 当前允许的自动刷新 |
| --- | --- | --- |
| 小红书 | 已有短链或带签名的地址先核验。只有裸地址时，按可信原标题查第一页，精确匹配笔记 ID 后核验带令牌的页面 | 已验证的短链首跳两次返回 307 到小红书根首页，且有作品 ID 和可信原标题时重新取链。签名长链尚无独立可靠的到期信号 |
| 抖音 | 按作品类型和 ID 构造移动分享页，或核验已有分享页 | 已有按 ID 查分享地址的适配器，尚无允许自动刷新的失效信号 |
| B 站 | 校验 AV 或 BV、分 P 和 CID 目录，保留短链展开后才出现的分 P | 已验证的 b23.tv 首跳两次返回 HTTP 200、无 Location、JSON 业务码 -404 时按作品 ID 和原分 P 重建 |
| 微信公众号 | 保留完整长短链，核对文章标识和正文 | 暂无已验证的换链方式 |
| 微信视频号 | 识别分享入口，已测页面只有脚本外壳，无法确认可读正文时返回提示页 | 暂无已验证的换链方式 |

两次信号仅用于判定已验证过的短链不再指向原作品。删除、登录或风控、仅支持在 App 内查看、普通 404、网络错误和其他不明确结果一律不触发付费刷新。没有自然到期的前后对照样本，不能保证所有过期都能识别。

## 供应商独立配置

在管理后台「配置 → 三方平台配置 → 业务配置」中按来源分别设置采集、链接解析和链接管理。[统一配置说明](data-providers.md)列出每个模块的生效条件。以下为同一篇小红书笔记的配置示例。

```mermaid
flowchart LR
  A[用户导入链接] --> B[链接解析 · 资产导入] --> C[DataXAPI 获取内容]
  D[用户打开原文] --> E{已有链接仍可读}
  E -- 是 --> F[直接打开]
  E -- 首次需查新地址或确认失效 --> G[链接管理 · 原文访问]
  E -- 无法确认 --> H[原文暂时无法访问]
  G --> I[TikHub 查询同一作品] --> J[核验新地址]
```

| 业务 | Worker 读取的配置 | 超级管理员切换入口 |
| --- | --- | --- |
| 内容采集 | `collectionProvider.<来源>` | `PUT /admin/api/v1/link-providers/collection/:source` |
| 资产导入 | `linkProvider.<来源>` | `PUT /admin/api/v1/link-providers/:source` |
| 原文访问 | `externalLinkProvider.<来源>` | `PUT /admin/api/v1/link-providers/access/:source` |

- [原文取链](../../src/modules/external-links/provider.ts)仅在需要外部查询时使用独立配置。小红书、抖音默认 JustOneAPI，可选 TikHub。抖音优先生成移动页，常规打开无需请求供应商。DataXAPI 仍可用于导入，尚未注册为原文取链供应商。
- [配置读取](../../src/modules/runtime-settings/registry.ts)对旧记录补入独立默认值，不读取导入选择作为默认值。导入与原文访问共用解析 Worker 凭据，分别记录最近调用。取链成功指供应商返回候选地址，交付前仍需核验页面。失败或缺少凭据时不会自动改用另一家。
- `GET /admin/api/v1/link-providers` 返回采集列表 `collectionSources`、导入列表 `sources` 与原文列表 `accessSources`。备选项取[能力清单](../../src/modules/data-providers/access.ts)与 Worker 近期上报的凭据交集。B 站、公众号和视频号仅显示实际处理方式。
- 三个入口均要求管理员会话、合法来源、CSRF 和超级管理员权限。采集提交 `{revision,providers}`，其余两项提交 `{revision,provider}`。不支持的组合返回 400，缺少凭据返回 503，版本过期返回 409。只变更当前业务和来源，记录审计。共享配置版本，冲突时刷新后重新确认。切换只影响下一次执行，不改写已有链接。

## 存储与执行

- [0098](../../migrations/0098_external_links.sql) 新增 `external_links` 一张表，另有未撤回资讯 ID 和内容版本的只读视图。公开作品按平台、作品 ID、分 P 复用，个人导入按资产隔离，旧版可编辑链接额外绑定地址摘要。访问地址加密保存，不保存供应商、响应正文或推测的有效期。
- API 检查[原始访问资格](../../src/modules/external-links/source.ts)，每名等待者独立复核。取链期间不占用数据库事务。单进程合并同一目标的网络工作，跨实例由 Redis 按地址版本互斥，失败冷却 15 秒。写入比对旧密文及更新时间，过时结果不能覆盖新记录。
- API 仅在需要外部查询时向 `extraction` 队列提交 `external-link.lookup`。Worker 用 10 秒一次性票据接收加密输入，查询结果加密返回。任务不重试，过期或重放不发起查询。供应商密钥留在 Worker。入口的取消信号预算为 20 秒。

## 本机验收

- 2026-12-29，`pnpm test:integration --ci-group=remaining` 通过 813 项，另有 14 项按环境条件跳过。[配置集成测试](../../tests/integration/runtime-configuration.test.ts)在隔离 PostgreSQL 和 Redis 下切换小红书的两项配置。模拟供应商请求依次到达 DataXAPI、TikHub、TikHub 和 JustOneAPI，覆盖一次导入、一次取链、切换中的旧请求失败、下一次请求使用新配置。没有产生实际费用。
- 使用本地 Chrome、真实 Admin 服务、一次性账号和模拟 Worker 凭据报告，在 1360 px 和 390 px 下核验。超级管理员分别切换和刷新回读，两次确认对应两条审计。取消未产生写入，普通管理员只能查看。凭据报告移除 TikHub 后显示缺少凭据，原文供选择的供应商不包含 DataXAPI。
- [服务流程](../../tests/unit/external-links-service.test.ts)、[权限来源](../../tests/unit/external-links-source.test.ts)、[探测](../../tests/unit/external-links-probe.test.ts)和[候选地址](../../tests/unit/external-links-candidate.test.ts)共 37 项，覆盖错误作品、重复换链、登录态变化、网络异常和供应商切换。
- `pnpm test:integration --external-world` 通过 124 项。一次性 PostgreSQL、Redis、Manticore 执行 0097 到 0098 的增量演练，重复应用为空，业务外键为 0。[入口和存储](../../tests/integration/world-external-links.test.ts)验证两实例合计 100 个并发打开只取链一次、旧写入冲突、分 P 恢复和资讯撤回。[BullMQ 测试](../../tests/integration/world-link-lookup.test.ts)验证一次性票据和队列内容保护。外部网页与供应商在自动化测试中使用模拟响应。
- 另用匿名 HTTP 核对 8 个公开样本。小红书分享短链可读，同笔记裸地址不可读。抖音视频和图集、B 站普通页和第 2 P、公众号文章均匹配。视频号仅有页面外壳。此轮未调用付费接口，未做真机 WebView 或线上部署验收。
