# HuoX 个人资产统计

## 单条录音处理进度

`POST /internal/v1/content-assets/recording-status` 只接受一个 `contentAssetId`。使用受信会话或已认领的聊天派发身份，复用录音处理状态查询。仅返回 `stage`、`failedStage` 和 `retryable`。例如待启动的录音返回 `{"stage":"pending","failedStage":null,"retryable":false}`。转写失败时按现有重试条件返回可否重试，查询本身只读。

隔离联调覆盖无正文录音、生成纲要、跨账号访问、会话撤销以及聊天任务取消和会话删除。不存在或不属于当前用户的录音返回 404。接口只供内部调用，先更新 API，再更新 Agent。

## 个人资产统计

`POST /internal/v1/content-assets/activity` 供 Agent 在受信身份下读取。请求体为 `{"days":7,"offsetDays":0}`。days 为 1 至 62 的整数，offsetDays 默认为 0，二者之和最多 62。以账号时区的今天零点为截止点，先向前跳过 offsetDays 天，再取 days 个完整自然日。

沿用 trusted-scope 和 chatExecution。事务里复核用户和会话，派发回合校验任务与认领状态。按创建时间计算仍有效的资产，含处理中，排除未编辑的系统预置。只统计现行六种来源，旧来源（如 home、manual）不计入总量或分类。每条纳入统计的资产按类型和来源各计一次。录音卡取 recorder_card，首页上传的音频归 home_upload。日期范围左闭右开，使用各自的本地午夜。查询预算为 3 秒。

返回现有 success/data/traceId 信封。data 包含 fromDate、toDateExclusive、timeZone、asOf、complete 和 rows。每行包含 date、assetKind、sourceKind、count。完整空窗口的 rows 为 []。调用方据此补齐空日。现行来源与类型不匹配、超时或身份无效时返回错误。

## 验证

基于 test 023da9c7。核对 Flutter be62372 的音频与写作上传，以及聊天工具通用事件解码。新增接口仅供内部调用。

| 命令 | 结果 |
| --- | --- |
| pnpm typecheck、pnpm lint、pnpm build | 通过 |
| pnpm test | 2,167 项通过 |
| pnpm test:integration | 真实隔离 PostgreSQL、Redis、Manticore，1,091 项通过，21 项按环境条件跳过 |

本机 Colima 的自动端口转发缺失，测试期间对本次容器临时建立了回环端口转发。覆盖空账号、跨账号、超过一页、夏令时、跨午夜、来源区分、预置、删除及恢复、会话失效、已认领派发、取消和会话删除。测试使用本地临时依赖与供应商替身。

独立的 25 条资产样本中，七日查询通过 `content_assets_source_recent` 索引读取 25 行，聚合出 8 行。20 个并发请求交替查 3 天和 7 天，全部分别返回 4 和 25 条。回环请求耗时中位数 67.28 ms，最大 73.88 ms。此数据仅用于小样本对账。
