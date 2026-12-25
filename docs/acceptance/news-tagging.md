# P11 资讯正文就绪后逐篇打标

[打标 Worker](../../src/modules/news-tagging/worker.ts) 消费外部世界现有的 `content_ready` 和 `withdrawn` 事件。正文或转写就绪后即可异步打标，无需采集侧发送通知，也不用等待切片完成。一个文章 ID 只维护一份全局打标结果，标签限定在启用的系统预置三级目录内。用户兴趣、推荐和推送由上层应用负责。

## 首次启用和恢复

1. 按顺序应用 [0083](../../migrations/0083_news_tagging.sql)、[0084](../../migrations/0084_news_tagging_batches.sql) 和 [0085](../../migrations/0085_news_tagging_ready.sql)。迁移只准备结构和权限。旧版日批清单保留供审计，Worker 和 Scheduler 的清单访问权限已收回。若有旧版进程，升级前先停止旧版打标，避免同时使用两套游标逻辑。
2. 设置 `WORLD_ENABLED=true` 后，负责 `maintenance` 队列的 Worker 自动启动打标。已经启用外部世界的环境升级后会自动开始处理，配置 Jev 时可能产生模型费用。Compose 通过 `MANTICORE_WORKER_URL` 和 `MANTICORE_WORKER_TOKEN` 提供正文读取配置。缺少 Manticore 时仍按外部世界原有规则拒绝启动。
3. 第一笔成功的消费事务锁定 `news_tagging_cursor`，将当日北京时间零点写入 `eligible_from`，即使没有就绪文章也会保存。数据库会一次性查询首次采集时间和事件序号，定位从哪里开始读取。已消费过事件的旧游标可向前回看当日早些时候的就绪事件。读取正文和模型调用发生在事务外。
4. 每次建任务和领取时都检查 `world_ingest_items.first_seen_at >= eligible_from`。首次发现时间决定范围，文章原始发布时间、重复采集时间和转写结束时间均不改变资格。旧版遗留的范围外任务保持原样，不自动领取。
5. 管理端暂停采集后，已入队的文章继续打标。将 Worker 的 `WORLD_ENABLED` 设为 `false` 并重启才会一起暂停打标。重新开启后沿用原起点和游标。多个 Worker 通过游标行锁、文章唯一键和逐篇租约协调。空闲时每 3 秒轮询一次。

### Jev 配置与异常恢复

- Worker 未配置 Jev 密钥或模型名时，启动时记录一次 `news_tagging.judge_unavailable` 告警。仍初始化首次启用时间、登记就绪事件和处理撤回，不领取模型任务。补齐配置并重启后续跑。显式填写错误的模型名、凭据格式或代理地址仍按配置规则校验。注入自定义打标器可以不配置 Jev。
- Jev 明确拒绝服务或返回服务端错误时，任务回到 `pending`，至少 60 秒后再试。如果 Jev 客户端给出更长的重试时间，则使用该时间。此类错误不消耗单篇失败次数。超时和网络中断可能发生在模型已经收到请求之后，仍采用有次数上限的重试策略。

假设北京时间 12 月 24 日 15:00 首次启用，起点固定为 12 月 24 日 00:00。

| 首次发现 | 正文就绪 | 结果 |
| --- | --- | --- |
| 12 月 23 日 23:59 | 12 月 24 日 16:00 | 跳过，即使 24 日再次采集到也不自动打标 |
| 12 月 24 日 00:00 | 12 月 24 日 09:00 | 启用时补入待办 |
| 12 月 24 日 23:59 | 12 月 25 日 00:07 | 就绪时入队，统计归入 24 日 |
| 12 月 25 日 09:00 | 12 月 25 日 09:01 | 按正常增量处理 |

## 运维查询

```sql
SELECT eligible_from AT TIME ZONE 'Asia/Shanghai' AS start_beijing, cursor_id
FROM news_tagging_cursor WHERE singleton;

SELECT collection_date, state, count(*) AS articles
FROM news_tagging_jobs
WHERE collection_date=(now() AT TIME ZONE 'Asia/Shanghai')::date
GROUP BY collection_date, state;
```

- `eligible_from` 为空表示尚未初始化。`cursor_id` 表示已接收事件的进度。处理结果看任务状态，`collection_date` 仅用于按首次发现日统计。
- 当前有效标签通过 `news_active_article_tags` 查询，调用方仍须遵循外部世界的可见性检查。
- `requeueArticle(pool, articleId)` 可显式重算启用范围内已完成或失败的单篇任务。重算前保留已有结果，成功后整篇替换，包括空集。切片重建、重复就绪事件和新增采集来源不触发自动重算。

## 扩展边界

| 要调整的环节 | 入口 |
| --- | --- |
| 别名、候选发现、候选数量 | [createRecall](../../src/modules/news-tagging/recall.ts) |
| 模型、问题、长文截取或分批 | [createJevJudge](../../src/modules/news-tagging/jev.ts) 或注入其他 Judge |
| 分数、去重与输出数量 | [createSelector](../../src/modules/news-tagging/classifier.ts) |
| 替换全部分类逻辑 | 实现 [ArticleTagger](../../src/modules/news-tagging/contracts.ts)，在 [Worker 组装处](../../src/entrypoints/worker.ts) 通过 startNewsTagging 的 replacement 参数注入 |
| 正文读取方式 | [ArticleReader](../../src/modules/news-tagging/processor.ts) |
| 就绪事件、任务创建、重试和游标 | [repository](../../src/modules/news-tagging/repository.ts) |

例如，仅切换判断模型和最终筛选策略时可组装如下实例。

```ts
const tagger = createClassifier('custom-v2', {
  judge: customJudge,
  select: createSelector(0.95, 2),
});
startNewsTagging(pool, config, log, undefined, tagger);
```

完整替换只需提供版本号和 `classify(article, catalog, signal)`。返回每个已评估标签的 ID、分数和生效 ID 列表，材料不足时返回空集并设置 `insufficient`。调用方在落库前重新读取当前启用的三级目录，拒绝伪造 ID、越级标签、重复 ID、未打分的选择或越界分数。目录变化会使在途任务重试。替换模型或策略时同步更改版本名。

## 首版规则

1. 通过 `worldChanges` 每页读取最多 100 个事件。仅正文就绪事件建任务，纯元数据事件跳过。建任务、撤回清理和推进游标在同一事务完成。按不可变文章 ID 去重，核对 `input_hash`。直接从 Manticore 按 ID 回读公开正文或转写，不等待搜索切片。
2. 仅使用从根到叶全部启用的三级标签。`news-v2` 从标题、平台话题、正文和别名匹配最多 8 个候选。命中二级采集来源的子标签在有词面依据时优先，不自动展开全部子标签。其他分支仍可入围。历史文章的三级来源 ID 仍可直接提供候选。别名只能匹配已有标签。名称相同的叶子通过完整路径和 ID 区分。没有候选不调用模型。只有话题标记的作品记为 `insufficient`。
3. 模型只收到清理后的标题、原文摘录及候选路径。超过 8000 个 UTF-16 单元时取首、中、尾及命中位置附近的文字，合并重复范围。按适配器上限分批，默认每批最多 8 个独立的 `noul` 问题。模型只返回分数。任何一批失败都不写入部分结果。
4. 默认阈值为 0.95，命中名称包含关系时保留较具体的主题。优先保留一个来源相关且过阈值的三级标签，再取最多两个其他合格主题。没有合格来源时仍可独立保留两个主题。允许跨分类及空集。上级标签从目录推导，不重复写入。
5. `tagged` 为有标签，`unmatched` 为正常判断后无匹配，`insufficient` 为材料不足。任务使用 90 秒租约与 75 秒处理时限。普通失败退避 10、20、40、80 秒，第五次失败进入 `failed`。退出中断不计失败。领取使用跳过锁定行的方式，过期令牌无法覆盖新结果。宕机恢复可能再次调用模型，数据库只接受当前持有者的完整结果。
6. 已撤回或祖先停用时有效关联视图立即隐藏相关行。收到 `withdrawn` 后清除关联和历史分数，禁止恢复。删除仍被文章引用的标签会返回已有的 `SYSTEM_TAG_IN_USE`。打标表不保存原文和用户身份。

## 开发分支验证记录

测试分支的正式编号和升级结果见[测试发布候选](external-world.md#2026-12-24-测试发布候选)。

- Node 26.11.0、pnpm 10.15.1。后端编译、全仓类型检查及变更文件 ESLint 通过。153 个文件共 2015 项单元及契约测试通过，包括 [分类及模型适配器测试](../../tests/unit/news-tagging.test.ts)。模型传输使用本地模拟。
- 独立 PostgreSQL、Redis、Manticore 环境从空库迁移至 0080。外部世界套件 12 个文件共 96 项通过。[打标集成测试](../../tests/integration/world-tagging.test.ts)覆盖从采集入库到正文就绪、切片前打标、首次启用当天补入、过往文章延迟转写排除、游标并发与重放、跨日暂停恢复、旧版任务隔离、随外部世界自动启动、缺少 Jev 时保留待办、暂停采集后处理积压、Jev 返回 503 后延迟重试、模型替换、租约和撤回。检查 public 物理外键数为零并核验索引和角色权限。没有读写开发库或生产库。
- App 只读复核 `535fcb2` 的 `lib/features/home/presentation/cd_home_page.dart`，SHA-256 为 `1ba1c32ebccaa83b86e803508658f6ace3b5b6f154b0cc83938afe3ced8ee639`。此次只涉及后台处理，未改客户端契约。
- 仓库现有发布清单仅到 0074，标准集成入口在发布预演时报 `RELEASE_REHEARSAL_PLAN_MISMATCH`。本轮用本地隔离测试副本在一次性空库调用项目迁移器，再运行相同外部世界套件。未修改发布清单，未完成正式发布预演。
- 本地另对 150 篇脱敏作品做离线回放。18 篇只有话题，130 篇能按相同候选 ID 集合复用先前判断分，2 篇候选集发生变化而跳过。修复了紧跟在话题闭合符后的正文被过滤问题。回放仅验证映射和处理行为，不能充当新版线上模型精度。此次开发未发起真实付费调用。
