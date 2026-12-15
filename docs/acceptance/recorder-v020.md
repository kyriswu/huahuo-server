# v0.2.0 录音卡后端联调与验收

同一时刻一张卡由一台手机使用。本人换手机后，同一账号可取回已有绑定。账号可以持有多张卡，每张卡同时只有一个有效所有者。解绑结束本次绑定，换绑生成新的绑定 ID。已归档的资产和原音继续归入库时的账号。[飞书评审稿](https://r1mn4zjib7v.feishu.cn/docx/EZWvdz0X8o1fAnxCR5kc0pEdnGR)

## App 接口

| 请求 | 使用位置 |
| --- | --- |
| [`GET /api/v1/recorder-bindings/status?deviceId={SN}`](https://app.apifox.com/project/8965877/apis/api-543298698) | “添加新设备”在连接蓝牙前查询。登录后可查单张卡，`data.isBound` 是唯一业务字段。任何账号持有有效绑定时为 `true`，从未绑定或已解绑时为 `false`。 |
| [`GET /api/v1/recorder-bindings`](https://app.apifox.com/project/8965877/apis/api-542191962) | 首页展示本人有效绑定。设备详情直接使用选中的列表项，按 `deviceId`（SN）可刷新单张卡的蓝牙绑定码、名称和设置，解绑后返回空列表。 |
| [`POST /api/v1/recorder-bindings`](https://app.apifox.com/project/8965877/apis/api-542192095) | 首次认领，或同账号换手机后取回有效绑定。新建绑定时 App 提交 SN（`deviceId`）、`bindingCode` 和 `transferMode`。本人重连可只传 SN，也可提交新码更新。 |
| [`PATCH /api/v1/recorder-bindings/:bindingId`](https://app.apifox.com/project/8965877/apis/api-542192117) | 改名、调整自动或手动传输、调整自动或手动生成。当前转写语言支持 `auto`。 |
| [`DELETE /api/v1/recorder-bindings/:bindingId`](https://app.apifox.com/project/8965877/apis/api-542192122) | 解绑所选录音卡，使该绑定的临时回执失效。 |
| [`GET /api/v1/recorder-recordings?deviceId={SN}`](https://app.apifox.com/project/8965877/apis/api-542192136) | 打开卡内存储页或开始同步前，一次取回本人在该卡的所有已入库录音，无分页。每项都返回原始 `recordingKey`、`status`、`contentAssetId`、`etag`、`durationMs`、`sizeBytes`（原音字节数）和 `recordedAt`（展示时间）。App 按 `recordingKey` 匹配卡内文件，`synced` 和 `deleted` 均跳过自动上传，仅 `deleted` 显示「恢复」。 |
| [`POST /api/v1/content-assets/{contentAssetId}/restore`](https://app.apifox.com/project/8965877/apis/api-543813524) | 用户点击「恢复」时，将匹配条目的 `contentAssetId` 放入路径，将同一条目的 `etag` 原样传入 `If-Match`（保留双引号），请求体传 `{}` 并携带本次恢复的 `X-Idempotency-Key`。恢复成功后刷新清单，该录音回到 `synced`。版本冲突返回 412，App 刷新清单确认当前状态。 |
| [`POST /api/v1/recorder-recordings`](https://app.apifox.com/project/8965877/apis/api-542192140) | 在请求体传卡的 `deviceId`、`recordingKey` 和 `uploadId`，用完成回执确认单条原音入库。App 可提交正整数毫秒 `durationMs`。同一台手机在响应丢失后重试，复用已有资产与首次入库的时长。 |
| [`POST /api/v1/content-assets/:contentAssetId/processing-runs`](https://app.apifox.com/project/8965877/apis/api-542192147) | 在资产详情开始生成或按服务端返回的允许动作重试，解绑后也可使用。 |

申请 [`POST /api/v1/media/upload-token`](https://app.apifox.com/project/8965877/apis/api-539018529) 时，App 对录音卡同时提交 `deviceId` 和 `recordingKey`。普通文件省略两者。后续按签名 PUT 上传，再通过 `uploadId` 查询状态或确认完成。现有 `GET /api/v1/content-assets` 可按 `bindingId` 筛选，录音卡条目返回处理阶段及可用的 `originalResourceId`。详情和播放使用现有资产接口和 `GET /api/v1/media/resources/:resourceId/playback`，处理失败后仍可听原音。普通录音沿用 `recording`；通用创建接口将 `recorder_card` 保留给专用入库流程。录音卡资产的原音引用受保护。

## 数据如何落库

全量 GET 按登录账号和 `deviceId`（原始 SN）校验有效绑定，再按同一账号和 SN 查询录音资产。查询串由 URL 编码器构造，保留 SN 的前导零、大小写和特殊字符。未绑定和他人绑定均返回 404。本人重新绑定同一张卡可读回此前录音，其他账号只能读取自己的记录。成功的空清单为 `data.items: []`。App 收到超时或失败时保留“待核对”并重试。仅完成 OSS 上传的文件要等入库成功才会进入清单。

全量清单按原始录音标识生成 `recordedAt`。例如 `20261120180334` 返回 `2026-11-20 18:03:34`，沿用录音卡钟面时间。非 14 位 ASCII 数字或无效日期时间返回 `null`，录音仍出现在清单中。App 展示时间取 `recordedAt`，本地去重取 `recordingKey`。列表通过资产的 `original` 引用读取同一账号下原文件的 `resources.size_bytes`，以整数 `sizeBytes` 返回。软删录音仍有关联原文件时也返回大小；缺少原文件或引用时返回 `null`。文件大小只保存在已有列中。

绑定状态查询按 SN 读取 `recorder_bindings_active_device` 有效绑定索引。“添加新设备”遇到 `true` 时停止连接。“我的设备”沿用本人已有绑定发起重连。状态查询与正式绑定是两次独立请求，期间有其他账号先绑定时，正式绑定仍返回 409。

| 动作 | 存储及事务 |
| --- | --- |
| 认领与解绑 | `recorder_bindings` 记录账号、SN、蓝牙绑定码、已知型号、显示名、传输和生成模式、转写语言及绑定时间。解绑写入 `unbound_at`。有效 SN 的部分唯一索引约束并发认领。 |
| 上传 | 文件字节写入 OSS；后端按登录账号和 SN 解析本次有效绑定，将内部 `bindingId` 与录音键写入 Redis 回执。完成确认时核验绑定和对象版本。完成 PUT 或完成上传确认后，App 继续请求单条入库。 |
| 入库 | 后端根据账号和 SN 取得当前有效绑定，将其 `bindingId` 与签发回执时的绑定比对，再在同一事务内认领 `resources`、保存可选的 `meta.durationMs`、记录空间占用、创建 `content_assets`、写入 `content_asset_resource_refs` 原音引用，按生成模式登记任务。失败回滚，提交后清理临时回执。 |
| 核对、删除与恢复 | 去重键为 `content_assets(user_id, source_id)`，仅适用于 `source_kind='recorder_card'`。每项的 `contentAssetId` 和 `etag` 均来自对应的 `content_assets` 行，即使缺少原音引用也会返回。软删和恢复保留来源与同一资产 ID，每次状态变更都会生成新的 `etag`。此次清单变更无需数据库迁移。 |
| 生成 | 自动模式随入库登记，手动模式在用户点击后登记。转写使用既有 FunASR 任务并保存正文。纲要任务读取对应正文版本和已发布模板，结果进入 `ai_template_runs`；App 可通过原有纲要结果接口获取。 |

从音频反查录音卡时，先按账号校验 `resources`，再通过 `content_asset_resource_refs.resource_id` 和 `content_asset_id` 找到录音资产。`source_id` 的两段分别是 SN 与硬件录音键的 UTF-8 Base64URL 编码，以点分隔。取 SN 与资产的 `user_id` 查询 `recorder_bindings`，即可找到该用户与这张卡的绑定历史。原音与设备是一对多关系，解绑或转给另一个账号也能识别历史资产的来源。

录音卡功能在迁移 `0009` 新增 `recorder_bindings`，复用已有资产、原文件、引用和任务表。迁移追加来源索引、账号级纲要任务约束、FunASR 的进行中任务唯一索引，以及 Worker 读取模板和保存运行结果的权限。[迁移 SQL](../../migrations/0009_recorder_bindings.sql)

迁移 `0013` 在已有绑定表增加可空字段 `binding_code text`，新绑定由服务端要求写入。App 传 1–256 个 UTF-8 字节的字符串，不能全为空白或含控制字符。服务端原样保存并返回，保留前导零。旧绑定返回 `bindingCode: null`，由本人下次连接时补录。`model_code` 改为可空，保留历史型号，新建记录返回 `modelCode: null`。绑定和设置更新的成功响应、设备列表中的每一项均包含这两个字段。 [增量迁移](../../migrations/0013_recorder_binding_code.sql)

迁移 `0014` 增加 `resources.meta JSONB NOT NULL DEFAULT '{}'::jsonb`，校验顶层为对象。App 通过录音入库请求的可选字段 `durationMs` 提交时长，范围为 1 至 9007199254740991 毫秒。历史文件和缺少原音引用的录音仍返回录音键，时长为 `null`。本次新增的账号与 SN 索引同时覆盖有效和软删录音。 [增量迁移](../../migrations/0014_resource_meta.sql)

## 联调条件和风险

- **首次认领与丢卡。** 登录账号可以先行认领无人绑定的 SN。知道空闲 SN 的人也可以先行认领，绑定码仅供 App 快速连接蓝牙。对已归其他账号的卡，服务端返回 409 `RECORDER_ALREADY_BOUND`，由原账号先解绑。新账号重新提交自己的绑定码并取得新的绑定 ID。
- **后台生成。** API 将会话 ID 和鉴权方式随任务保存。Worker 在请求模型前检查会话归属、有效期、账号和原文版本，通过共享的 `HUAHUO_AGENT_BASE_URL` 调用 `POST /internal/v1/ai-template-runs`，使用已发布的 `smart_outline`。测试 ACK 的 Worker Pod 通过 `huahuo.io/agent-trusted` 标签进入 Agent 的私网访问策略。测试 ACK 使用已有共享运行账号的会话读取权限。使用独立数据库账号的环境需预先授予该账号对 public.user_sessions 的 id、user_id、revoked_at、expires_at 和 access_expires_at 五列的 SELECT 权限。旧录音已有转写且因未配置服务失败时，App 可通过现有“重新生成”操作补入当前会话，只运行纲要。
- **原音与费用。** 自动转写因配置或额度不足而无法启动时，入库保留原音，列表与详情返回失败阶段。永久文件空间不足时，入库事务整体回滚，完成回执可在有效期内重用。
- **供应商响应丢失。** 服务端仍在核对已提交的转写时，用户继续查看当前任务。作业已关闭、任务以失败结案且没有可用转写时，用户可以复用原音手动重试。新旧录音均以列表或详情的 `processing.allowedActions` 是否包含 `retry` 为准。Agent 明确拒绝的纲要可沿用原运行 ID 和模板版本重试。Agent 超时、响应丢失或 Worker 发出请求后退出时，该运行停止重试，保留已有转写。
- **解绑时仍在传输。** 已经签出的 OSS URL 可用到自身过期。解绑后服务端拒绝旧绑定继续申请签名、确认或认领文件；即使本人解绑后立即重绑同一张卡，旧回执也不能用于新绑定入库。App 在解绑或退出账号时应停止旧队列，重连后先拉全量清单再决定可导入的文件。尚未申请凭证的本地任务由 App 隔离。
- **数据库升级。** 既有客户端曾可自填资产来源。升级前核对 `recorder_card` 是否已被占用，迁移发现存量同名来源会停止，避免误认作已核验录音。对资产和任务表建索引需要评估目标库规模和写锁窗口；历史环境需按现有账本升级。发布新版 API 前先应用 0013，客户端需能读取空型号和历史空绑定码。新旧 API 的首绑请求字段不同，应协调 API 与 App 的切换。本轮先应用 0014，再切换全量 GET 与 App。旧的 `POST …/recordings/sync-status` 已从路由移除，全量 GET 和单条入库已改为使用 SN；客户端可以直接采用新路由。发布时评估目标资产表建索引的写锁窗口。

## 验收依据

- 使用 Node 26.11.0、pnpm 10.15.1 执行。类型检查、ESLint、构建、本地与云环境的 Compose 示例配置解析均通过。单元及契约测试通过 1,228 项；隔离 PostgreSQL／Redis 集成测试通过 486 项，7 项依赖 Milvus 的搜索用例跳过。
- App 源码参照为 `3f7b663`。本轮按当前工作树 CodeGraph 核对了 API 装配、同步路由、资产事务、FunASR 的成功回调和 Worker 纲要入口。普通手机录音和录音卡共用既有文件播放接口。
- 数据库使用 PostgreSQL 17.9，临时上传回执使用 Redis 7.4.8。原方案演练从基线 1 升级至 6，再次运行待执行迁移为零；五个数据库角色均执行了迁移验收，包括业务 Schema 的物理外键数为零和角色权限检查。测试运行器把仓库的原始初始化脚本复制进临时容器，适配 macOS Docker Desktop 的宿主机挂载执行权限。
- 并发认领、同账号换手机、跨账号访问和解绑重绑见[绑定测试](../../tests/integration/recorder-bindings.test.ts)。上传、原音播放、软删重扫、空间占用和解绑期间的上传确认见[文件与资产测试](../../tests/integration/storage.test.ts)。
- 生成链路覆盖回调重放、纲要版本、后台执行、失败阶段和重试。提交前确认原音对象或版本不可用时，任务以 `FUNASR_ORIGINAL_AUDIO_UNAVAILABLE` 结案并释放预留积分，详情提示重新上传。隔离验收使用真实 PostgreSQL 和 Redis、测试文件及 FunASR HTTP 替身。详情见[转写工作流](../../tests/integration/funasr-workflow.test.ts)和[录音处理测试](../../tests/integration/recording-processing.test.ts)。

2026-12-01 的绑定规则变更通过 1,233 项单元与契约测试，隔离 PostgreSQL / Redis 集成测试通过 495 项、跳过 7 项。覆盖并发认领、跨账号拒绝、原账号解绑后重绑、历史空码补录、前导零和幂等重试。新增 SN 状态查询后，工作区集成测试通过 496 项、跳过 7 项。状态用例验证登录、SN 校验、本人和其他账号查询、解绑与再次认领。

全量清单改用 SN 前，时长入库和按绑定查询通过 Node 26.11.0 下的类型检查、ESLint、构建和 1,233 项单元及契约测试。真实隔离 PostgreSQL 17.9 / Redis 7.4.8 集成通过 497 项，另有 7 项 Milvus 用例跳过。当时按 liuyucheng 迁移链从基线升至 0011（对应合并后的 0014），重放无待执行项。验收覆盖同账号重绑和跨账号转让、113 条录音含软删和缺少原音引用、录音键原样返回、时长可空、入库重试以及旧路由返回 404。上传链使用本地 OSS 替身。

**单卡全量查询实测（改用 SN、增加时间及大小字段前）。** 在隔离 PostgreSQL 17.9 中为同一账号的 10 张卡各构造 10,000 条录音。选中卡有 2,000 条软删、1,250 条时长未知，GET 完整返回 10,000 个不同录音键。9 字符录音键样本的 UTF-8 JSON 响应共 660,834 字节（未压缩）。通过 Fastify 注入实际路由，首次请求 47.8 ms，随后五次的中位数为 19.7 ms。查询计划命中 `content_assets_recorder_device` 和原音引用、资源的主键索引。本组数据用于验证服务端查询和序列化，实际设备的历史量、无线网络耗时及 App 解析内存待真机联调。

**SN 接口验收。** 使用 Node 26.11.0 和 pnpm 10.15.1 通过类型检查、ESLint、构建及 1,233 项单元和契约测试。真实隔离 PostgreSQL／Redis 集成测试通过 497 项，另有 7 项 Milvus 用例跳过。回归覆盖含特殊字符的 SN、普通文件上传、三步使用同一 SN 签发和核验回执、软删与重绑查询、原绑定内重试、同账号解绑再重绑后拒绝旧回执，以及换账号隔离。已认领文件继续归原账号。入库后的 24 小时内，服务端通过既有幂等记录校验已消费的回执与绑定批次；超出窗口可用全量清单核对结果。这次契约切换无需再追加迁移。

2026-12-02 的全量响应验证通过 1,233 项单元及契约测试和 497 项隔离 PostgreSQL／Redis 集成测试，另有 7 项 Milvus 用例跳过。上传链使用本地 OSS 替身，核对了返回的实际字节数、软删和恢复、缺少本人原音、不同账号原音引用，以及录音卡时间显示。

统一字段后的 HTTP 测试覆盖了从资产列表删除、按卡内原始 `recordingKey` 匹配并恢复、刷新清单的完整流程。`synced` 和 `deleted` 均返回相同的 7 个字段。同一条录音在删除和恢复前后沿用原 `contentAssetId`，每次状态变化后均返回新的 `etag`。113 条录音的清单用例还核验了缺原音引用及账号、设备间的数据隔离。类型检查和 ESLint 通过，单元及契约测试通过 1,288 项，隔离 PostgreSQL / Redis 集成测试通过 506 项、跳过 7 项。上传使用本地 OSS 替身。[恢复流程测试](../../tests/integration/storage.test.ts) · [清单测试](../../tests/integration/recorder-bindings.test.ts)

## Apifox 同步

主分支已回读确认全量 GET、录音入库 POST 和上传凭证 POST 均使用 `deviceId`，通用新建资产文档的录音归档链接也已改为现行路径。原 `sync-status` 与按 `bindingId` 查询或归档录音的路径均已移除。

花火 AI 主分支已移除按绑定 ID 查询单卡详情的 GET 条目，保留同路径的设置更新和解绑操作。当前接口见上表，包括 [SN 绑定状态查询](https://app.apifox.com/project/8965877/apis/api-543298698)。

已在花火 AI 项目（8965877）主分支（8771298）回读确认 7 条原接口。设备范围的上传、解绑和原音访问见[申请上传凭证](https://app.apifox.com/project/8965877/apis/api-539018529)、[完成上传](https://app.apifox.com/project/8965877/apis/api-539018533)和[播放原音](https://app.apifox.com/project/8965877/apis/api-539018520)。保留来源、按卡筛选、处理状态和原音引用约束见[资产创建](https://app.apifox.com/project/8965877/apis/api-539018651)、[列表](https://app.apifox.com/project/8965877/apis/api-539018656)、[详情](https://app.apifox.com/project/8965877/apis/api-539018659)和[更新](https://app.apifox.com/project/8965877/apis/api-539018661)。

上一轮在主分支补齐了 8 条绑定、同步与处理接口，均在「App 通用组件 / 录音卡」。[上传状态查询](https://app.apifox.com/project/8965877/apis/api-542192155) 在「App 通用组件 / 文件上传与访问」，覆盖临时上传、已完成、已取消、已过期和已认领五种状态。已通过官方 CLI 回读全部 9 个条目的请求、响应、鉴权和示例，确认每个方法与路径只有一个条目。

前次更新的 5 条既有条目中的 9 个响应示例已逐项回读，名称、正文、顺序和对应响应与写入前一致，平台重新分配了示例内部 ID。
