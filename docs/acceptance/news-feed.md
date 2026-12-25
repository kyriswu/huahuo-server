# P11 用户关注与资讯推荐流

## 匹配范围

App 主动拉取。用户按账号关注三级系统标签，只有资讯正式命中的同一个标签 ID 才会匹配。关注多个标签时取并集，同一篇只展示一次，并返回全部匹配标签。采集任务仍按后台的二级选题运行。没有推送任务、离线收件箱、系统通知或新增模型调用。

推荐窗口随北京时间零点移动。例如 12 月 25 日 10 点查询，范围从 12 月 24 日 00:00 到查询时刻。12 月 26 日零点起，12 月 24 日的文章不再返回。依据是 `world_ingest_items.first_seen_at`，与平台发布时间、再次采集、转写完成和打标完成时间无关。新增关注立即匹配窗口内的既有打标结果。改标签、撤回或取消关注后重新查询即生效。

## 客户端接口

以下五个接口使用现有登录鉴权。网关校验会话，服务端从可信身份读取当前用户并核验会话。请求均无正文，无需传用户 ID，不接收幂等键。成功响应统一为 `{success:true,data,traceId}`，失败沿用 `{success:false,error,traceId}`。

| 方法 | 路径 | 用途及 data |
| --- | --- | --- |
| GET | `/api/v1/news/tags` | `items` 为一级、二级、三级树。每级有 `id`、`name`、`display.background`，前两级有 `children`。叶子带 `available`、`followed`。停用路径只保留该用户已关注的叶子，允许取消 |
| PUT | `/api/v1/news/follows/{tagId}` | 关注可用的三级标签，返回 `{tagId,followed:true}`。重复请求保持关注 |
| DELETE | `/api/v1/news/follows/{tagId}` | 取消当前账号关注，返回 `{tagId,followed:false}`。重复请求保持未关注 |
| GET | `/api/v1/news/feed?limit=20&cursor=…` | 首次省略游标。`limit` 默认 20，范围 1 至 50。返回 `items`、`hasFollows`、`hasMore`、`nextCursor` |
| GET | `/api/v1/news/articles/{articleId}` | 同一推荐范围内的资讯详情，返回卡片字段和完整 `parts`。每段包含 `part`、`origin` 和纯文本 `text` |

卡片字段包括字符串 `articleId`、`title`、`description`、`platform`、`author`、`sourceUrl`、可空的 `coverUrl` 和 `publishedAt`，以及命中的 `matchedTags: [{tagId,name}]`。描述最多展示 300 个 Unicode 码点。平台发布时间使用 UTC ISO 字符串，未知时返回 null。客户端应将外部来源的标题、描述和正文按不可信文本展示。

按首次采集时间和文章 ID 降序分页。游标保留微秒精度并绑定用户，客户端原样回传。每次拉取都重算时间窗口和关注关系。切换关注、跨日或刷新时从首页开始。若连续多条候选已不可读，服务端最多检查 `max(32, 3 × limit)` 条。即使本页为空，也按 `hasMore` 和 `nextCursor` 决定是否继续。末页返回 null 游标。`hasFollows` 反映是否保存过尚未取消的关注，包括暂时停用的路径。

| 状态码 | 处理方式 |
| --- | --- |
| 400 | 校验参数、请求体及幂等头。游标错误或跨账号使用返回 `NEWS_CURSOR_INVALID`，应从首页刷新 |
| 401 | 缺少可信身份或会话失效，走现有重新登录流程 |
| 404 | `NEWS_TAG_NOT_AVAILABLE` 表示目标非可选三级标签。`NEWS_ARTICLE_NOT_FOUND` 包括过期、未匹配、撤回、正文未就绪或目录指纹不符 |
| 503 | `NEWS_FEED_UNAVAILABLE` 表示需要读取资讯时索引未配置、读取失败或原文校验失败，不能解释为空列表 |

## 标签图片

`GET /api/v1/news/tags` 仍需登录。每级节点均有大小背景图字段，下例为仅配置小图的三级节点。

```json
{
  "id": "75ed3cee-ebcf-4aad-b50d-b142c80580bb",
  "name": "网球",
  "available": true,
  "followed": true,
  "display": {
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

- API 通过 [推荐服务](../../src/modules/news-feed/service.ts) 批量读取 Manticore 目录，校验公开状态、撤回标记、正文就绪和内容指纹。详情复用原文读取与分块校验。读取期间不占用数据库连接，返回前再查有效匹配。
- 使用 API 的外部世界只读连接，未启用独立关键词检索时复用 API 的 Manticore 连接。需要 `world_articles_v1` 和 `world_source_blocks_v1` 读权限。无需启用 SAG2。
- 关注写入和后台编辑标签共用字典锁。Admin 检查关注表的标签 ID，已有关注时拒绝删除。服务端不将关注关系写入采集配置。
- 上线前以目标实际发布版本重核迁移编号、索引构建窗口和角色授权。发布清单按四个数据库运行角色演练，H5、Web 无变更。迁移期间旧版 Admin 不能保护新关注，在所有实例切换前不操作后台删除标签。

## 测试与边界

- [接口集成测试](../../tests/integration/world-feed.test.ts) 使用隔离 PostgreSQL、Redis 和 Manticore，通过 Fastify 注入真实路由，测试账号使用本地会话夹具，文章和打标结果使用受控数据。覆盖昨天零点前后、相同时间分页、同篇多标签、跨用户游标、撤回、标签停用、正文不一致、空批继续翻页和索引不可用。
- [标签管理](../../tests/integration/system-tags.test.ts)、[角色权限](../../tests/integration/world-schema.test.ts) 和[普通关联索引](../../tests/integration/no-foreign-keys.test.ts) 分别核对防误删、权限边界和零外键。
- App 只读基线为 `535fcb2`，首页仍展示样例。没有修改客户端、执行测试环境部署、访问真实第三方平台或使用付费模型。新接口尚无客户端联调证据。
