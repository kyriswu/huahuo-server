# P11 用户关注与资讯推荐流

## 匹配范围

App 主动拉取。用户按账号关注二级主题。文章仍只打三级标签。每次拉取时，将文章有效三级标签的父 ID 与当前用户关注的二级主题 ID 匹配。多个主题取并集，每篇文章只展示一次。采集任务仍按后台的二级选题运行。没有推送任务、离线收件箱、系统通知或新增模型调用。

例如用户关注「球类运动」后，标为「网球」或「羽毛球」的文章均可入选。同篇文章同时命中这两个子标签时，`matchedTags` 只返回一次「球类运动」。新增子标签后无需重新关注。尚无可用子标签的启用主题也能关注。

推荐窗口随北京时间零点移动。例如 12 月 25 日 10 点查询，范围从 12 月 24 日 00:00 到查询时刻。12 月 26 日零点起，12 月 24 日的文章不再返回。依据是 `world_ingest_items.first_seen_at`，与平台发布时间、再次采集、转写完成和打标完成时间无关。新增关注立即匹配窗口内的既有打标结果。改标签、撤回或取消关注后重新查询即生效。

## 客户端接口

以下八个接口使用现有登录鉴权。网关校验会话，服务端从可信身份读取当前用户并核验会话。请求均无正文，无需传用户 ID，不接收幂等键。成功响应统一为 `{success:true,data,traceId}`，失败沿用 `{success:false,error,traceId}`。

| 方法 | 路径 | 用途及 data |
| --- | --- | --- |
| GET | `/api/v1/news/domains` | `myDomains` 为已关注二级主题，含停用项。集合 `recommendedDomains` 按系统顺序返回全部启用一级分类，各分类的 `children` 含已关注和未关注的全部启用二级主题，无子项时为 `[]`。两级均有 `display.background.small` 和 `large`，二级含 `available` 和 `followed`。不返回三级标签，无热度排序 |
| GET | `/api/v1/news/domains/{tagId}/articles` | 传二级主题 ID。返回 `domain`（含大小图、名称、关注状态）、`items`、`hasMore` 和 `nextCursor`。支持 limit 和 cursor |
| GET | `/api/v1/news/domains/{tagId}/articles/{articleId}` | 领域内正文，返回卡片和 parts。与个人推荐详情分开校验 |
| GET | `/api/v1/news/tags` | `items` 为一级、二级、三级树。每级有 `id`、`name`、`display.background`，前两级有 `children`。仅二级主题带 `available`、`followed`。三级只展示可用项。主题或一级分类停用时保留已关注主题，禁用关注，子列表为空，允许取消 |
| PUT | `/api/v1/news/follows/{tagId}` | 关注可用的二级主题，返回 `{tagId,followed:true}`。重复请求保持关注 |
| DELETE | `/api/v1/news/follows/{tagId}` | 按二级主题 ID 取消当前账号关注，返回 `{tagId,followed:false}`。重复请求保持未关注 |
| GET | `/api/v1/news/feed?limit=20&cursor=…` | 首次省略游标。`limit` 默认 20，范围 1 至 50。返回 `items`、`hasFollows`、`hasMore`、`nextCursor` |
| GET | `/api/v1/news/articles/{articleId}` | 同一推荐范围内的资讯详情，返回卡片字段和完整 `parts`。每段包含 `part`、`origin` 和纯文本 `text` |

领域浏览只需登录。文章命中该二级主题下任一有效三级标签即可，不依赖个人关注。沿用两日窗口、目录校验和分页规则，游标绑定账号和主题。`matchedTags` 只含所查二级主题。个人推荐流及其详情仍要求命中关注。

卡片字段包括字符串 `articleId`、`title`、`description`、`platform`、`author`、`sourceUrl`、可空的 `coverUrl` 和 `publishedAt`，以及命中并按二级主题 ID 去重的 `matchedTags: [{tagId,name}]`。描述最多展示 300 个 Unicode 码点。平台发布时间使用 UTC ISO 字符串，未知时返回 null。客户端应将外部来源的标题、描述和正文按不可信文本展示。

按首次采集时间和文章 ID 降序分页。游标保留微秒精度并绑定用户，客户端原样回传。每次拉取都重算时间窗口，个人推荐流还会重算关注关系。切换关注、跨日或刷新时从首页开始。若连续多条候选已不可读，服务端最多检查 `max(32, 3 × limit)` 条。即使本页为空，也按 `hasMore` 和 `nextCursor` 决定是否继续。末页返回 null 游标。`hasFollows` 反映是否保存过尚未取消的关注，包括暂时停用的路径。

| 状态码 | 处理方式 |
| --- | --- |
| 400 | 校验参数、请求体及幂等头。游标错误或跨账号使用返回 `NEWS_CURSOR_INVALID`，应从首页刷新 |
| 401 | 缺少可信身份或会话失效，走现有重新登录流程 |
| 404 | `NEWS_TAG_NOT_AVAILABLE` 表示目标并非可用二级主题。`NEWS_ARTICLE_NOT_FOUND` 包括过期、未匹配、撤回、正文未就绪或目录指纹不符 |
| 503 | `NEWS_FEED_UNAVAILABLE` 表示需要读取资讯时索引未配置、读取失败或原文校验失败，不能解释为空列表 |

Apifox 花火AI 主分支已更新并回读[标签树](https://app.apifox.com/project/8965877/apis/api-551996883)、[关注](https://app.apifox.com/project/8965877/apis/api-551996912)、[取消关注](https://app.apifox.com/project/8965877/apis/api-551996913)、[推荐流](https://app.apifox.com/project/8965877/apis/api-551996916)、[详情](https://app.apifox.com/project/8965877/apis/api-551996917)。另新增并回读[领域标签页](https://app.apifox.com/project/8965877/apis/api-552006849)。另已创建并回读[领域文章列表](https://app.apifox.com/project/8965877/apis/api-552010188)及[领域文章详情](https://app.apifox.com/project/8965877/apis/api-552010189)。共 45 个响应示例通过服务端 Schema 校验。公开读图接口保持原样。

## 精选领域

从 `GET /api/v1/news/domains` 的 `data.recommendedDomains` 依次读取各分类的 `children`，筛选 `display.featured === true` 的二级主题。无需合并 `myDomains`，已关注的可用项仍在目录内。没有精选时结果为空，不自动改用热度排序。标签树和领域文章列表的 `domain` 也返回此标记。

## 标签图片

`GET /api/v1/news/tags` 仍需登录。标签树、领域页和领域文章列表的 display 均含大小背景图、图标地址及字体颜色。颜色使用 `#RRGGBB`，各项未配置时为 null。图标路径中的 size 为 icon。下例为配置字体颜色和小图的三级节点。

```json
{
  "id": "75ed3cee-ebcf-4aad-b50d-b142c80580bb",
  "name": "网球",
  "display": {
    "featured": false,
    "fontColor": "#2563EB",
    "icon": null,
    "background": {
      "small": "https://app.example.com/api/v1/public/system-tag-backgrounds/75ed3cee-ebcf-4aad-b50d-b142c80580bb/small/ca72ef17-be57-4f13-a493-a1e6974749ff.png",
      "large": null
    }
  }
}
```

未配置、该节点或其上级停用时，对应图片地址为 `null`。推荐流和详情中的 `matchedTags` 仍只含标签 ID、名称。

直接对返回的地址发起匿名 GET。API 通过私有 OSS 读取并返回图片字节，地址无需续签。图片仍被该可用标签引用且对象和域名保留时，地址不随时间、登录状态或 OSS 签名变化。服务端核对完整层级状态、标签 ID、尺寸及当前文件名后支持 ETag 复核。缓存有效返回 304。替换图片产生新地址，旧图、已移除或停用对象返回 404。配置或存储暂不可用返回 503。参见[后台维护与保留要求](system-tags.md#大小背景图)。

## 数据与角色

[0090](../../migrations/0090_news_tag_follows.sql) 新增 `news_tag_follows`、反查索引和采集时间索引。新只读视图 `news_feed_candidates` 将 `news_active_article_tags` 限定在两天窗口内，只提供文章 ID、标签 ID、首次采集时间和内容指纹。API 无采集表直读权限。没有新增物理外键、内容副本或历史回填。

- 本次沿用关注表，`news_tag_follows.tag_id` 只写入二级主题 ID。`news_article_tags.tag_id` 保留三级标签 ID。按无历史关注数据处理，无新增迁移。列表和详情复用[同一匹配关系](../../src/modules/news-feed/repository.ts)。
- API 通过 [推荐服务](../../src/modules/news-feed/service.ts) 批量读取 Manticore 目录，校验公开状态、撤回标记、正文就绪和内容指纹。详情复用原文读取与分块校验。读取期间不占用数据库连接，返回前再查有效匹配。
- 使用 API 的外部世界只读连接，未启用独立关键词检索时复用 API 的 Manticore 连接。需要 `world_articles_v1` 和 `world_source_blocks_v1` 读权限。无需启用 SAG2。
- 关注写入和后台编辑标签共用字典锁。Admin 检查关注表的标签 ID，已有关注时拒绝删除。服务端不将关注关系写入采集配置。
- 上线前以目标实际发布版本重核迁移编号、索引构建窗口和角色授权。发布清单按四个数据库运行角色演练，H5、Web 无变更。迁移期间旧版 Admin 不能保护新关注，在所有实例切换前不操作后台删除标签。

## 测试与边界

- [接口集成测试](../../tests/integration/world-feed.test.ts) 使用隔离 PostgreSQL、Redis 和 Manticore，通过 Fastify 注入真实路由，测试账号使用本地会话夹具，文章和打标结果使用受控数据。覆盖昨天零点前后、相同时间分页、同篇多个子标签归并、跨主题去重、新增子标签动态命中、跨用户游标、撤回、标签停用、正文不一致、空批继续翻页和索引不可用。
- [标签管理](../../tests/integration/system-tags.test.ts)、[角色权限](../../tests/integration/world-schema.test.ts) 和[普通关联索引](../../tests/integration/no-foreign-keys.test.ts) 分别核对防误删、权限边界和零外键。
- App 只读基线为 `535fcb2`，首页仍展示样例。没有修改客户端、执行测试环境部署、访问真实第三方平台或使用付费模型。新接口尚无客户端联调证据。

## 外部世界文章沉淀

首页与领域的列表项和详情均返回当前账号的 `assetSave`。未沉淀为 `not_saved` 和空 ID。已沉淀为 `saved`，软删除后为 `deleted`，两者都返回原 `contentAssetId`。列表在匹配标签时一并读取当前账号的资产，不逐条查询。

`POST /api/v1/content-assets` 沿用幂等键和 App 提交的标题、Markdown 正文。传 `sourceKind=external_world`、`assetKind=link` 和 `sourceId=articleId`（十进制字符串）。首次保存校验公开目录、撤回状态、正文就绪状态、有效领域、时间窗口和内容指纹，无需关注。无效 ID 返回 400 `NEWS_ARTICLE_INVALID`，文章不可用返回 404 `NEWS_ARTICLE_NOT_FOUND`，索引不可用返回 503 `NEWS_FEED_UNAVAILABLE`。

迁移 0097 新增可空的 `content_assets.news_article_id`，按账号和文章建立部分唯一索引，保留原文 URL 供链接资产读取。省略来源 ID 或传 HTTP(S) URL 不建立文章关联，历史资产不按 URL 推断。不同文章 ID 独立沉淀。同一账号重复提交复用已有资产，不覆盖编辑。删除后新旧幂等键均返回 409 `NEWS_ASSET_DELETED`，恢复后继续复用原 ID。

本地隔离运行 `node scripts/integration.mjs --external-world`，13 个测试文件共 161 项通过。真实 PostgreSQL、Redis 和 Manticore 使用受控数据。覆盖四个读取入口、跨账号、并发、删除重试和恢复，迁移从 95 升至 97，重跑无新增迁移，业务外键为零。App 只读版本 535fcb2 未找到对应调用，未进行客户端联调。Apifox 花火AI 主分支的创建资产和四个资讯条目已更新并回读。发布前需按目标实际成功记录重新核对清单和索引构建窗口。

测试发布候选按已验收的 `70209897` 重新演练。独立库从 96 升到 97，仅执行 0097，重复执行为空。切换到文章沉淀兼容用例后，外部世界套件共 12 个文件、119 项通过，不再附带上一期默认资产的 42 个身份用例。类型检查、Lint 和构建通过。
