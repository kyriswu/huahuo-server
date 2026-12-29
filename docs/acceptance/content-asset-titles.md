# 图片与音视频默认标题生成

创建资产时沿用原有标题要求。仅对下列默认标题异步命名，不回填历史数据。

## 生效范围

| 类型 | 触发点 | 默认标题判断 | 内容依据 |
| --- | --- | --- | --- |
| 上传图片 | `saveImageInterpretation` 成功保存解读正文后 | 当前 title 恰好为“图片笔记” | 图片解读文字 |
| 录音卡 | `finishAudioTranscription` 成功发布转写后 | audio、sourceKind=recorder_card，原音 Resource 有效，title 等于其 file_name 或本条录音的 recordingKey | 转写正文 |
| 手机录音 | `finishAudioTranscription` 成功发布转写后 | audio、sourceKind=home_upload，title 匹配 `^recording_[0-9]{13}_[A-Za-z0-9]+$` | 转写正文 |
| 音频文件、文件视频、相册视频 | 客户端上传音轨，服务端发布转写后 | audio、sourceKind=home_upload，完整匹配 `^(audio\|video\|album_video)_[0-9]{13}_[A-Za-z0-9]+$` | 转写正文 |
| 原视频直传 | 服务端提取音轨并发布转写后 | 提交时省略 `title`，当前标题仍等于本次视频任务保存的默认值 | 转写正文 |

没有可读文字、生成失败或输出无效时保留原标题。自动命名只更新资产标题、资产版本、etag 与同步游标，原文件名、正文版本及 contentStatus 不变。开启知识库时更新索引元信息。客户端可刷新原有详情或列表。

任务入队时保存原标题、正文版本和资产版本，执行前及写回前均核对当前值。改名后又改回默认名、正文编辑、删除和恢复都会使旧结果失效。系统自动采用首次纲要时，在资产锁内同步更新标题任务的预期版本。其他元信息变更仍可能令命名跳过并保留原标题。

## 首页音视频导入（2026-12-29）

客户端在本地提取音轨后走通用创建。此前只识别手机录音的 `recording_`，会漏掉另外三个前缀。通用创建仍要求非空标题，无法区分与完整占位格式恰好一致的手填值。普通文件名、后缀不符或只有前缀的标题均保留。

直接上传原视频走 [submitVideoTranscription](../../src/modules/content-assets/service.ts)。省略标题时，将按现有规则生成的初始标题保存为[音轨准备任务](../../src/modules/content-assets/video-transcription.ts)的 `defaultTitle`，最多 240 个字符，文件名不可用时沿用“视频转写”。准备阶段重试沿用首次提交的值，转写重试复用已登记的 WAV。发布正文时按资产和实际转写的 WAV 查找准备任务，并检查用户归属。显式标题即便等于文件名或符合 App 占位格式也保留。没有记录默认标题的旧视频准备任务不根据文件名推断。

用当前工作树 CodeGraph 和源码复查了提交、重试和转写发布。普通转写与等待声纹匹配的转写分别经 `FunAsrStore.record` 和 `publishVoiceprintTranscript` 进入 `finishAudioTranscription`。标题任务只在成功发布正文后入队，继续复用纲要的任务身份。链接视频保留解析标题，文档、创作和聊天保存的资产沿用提交标题。图片与录音卡规则未变。

修复前，三个 App 前缀和省略标题的直传视频均未生成标题任务，准备重试也没有原始默认值。修复后，[标题](../../tests/integration/content-asset-titles.test.ts)、[视频准备](../../tests/integration/video-preparation.test.ts)、[提交与重试](../../tests/integration/video-transcription-api.test.ts)等 7 个集成文件共 146 项通过，覆盖重复回调、相似自定义标题、同名显式标题以及转写期间改名。类型检查、Lint、构建和 2,257 项单元及契约测试通过。

[FunASR 工作流](../../tests/integration/funasr-workflow.test.ts)另有 79 项通过。原视频经上传、准备音轨、转写、调度和标题写回后，详情返回新标题，正文版本未变。等待声纹匹配时不提前命名，超时发布转写后仅创建一个标题任务。集成环境使用本机隔离 PostgreSQL、Redis 和 Manticore，视频转换、OSS、转写与 Agent 均使用替身。未连接真机或调用付费服务，无迁移、部署或历史回填。

## 后台任务鉴权（2026-12-29）

已受理的录音和图片处理完成后，即使没有原会话信息，也能按上述条件创建标题任务。[标题 Worker](../../src/modules/content-assets/title-jobs.ts) 与[录音纲要](../../src/modules/funasr/recording-outline.ts) 共用 `templateTaskOrigin`。Worker 在持有任务租约时核对任务类型、所属用户和输入，调用模型前和写回时均核对账号状态、资产归属和版本。账号停用后不再发起生成，已返回的结果也不能写回。

用户身份来自数据库中已认领的任务。原会话 ID 只用于内部调用关联，缺失时用任务 ID。Worker 不查找其他会话，不要求短期访问令牌仍有效。用户退出登录后，已受理的任务仍可完成，失效会话不能继续访问资产。旧的失败任务不会自动补跑。

[标题集成测试](../../tests/integration/content-asset-titles.test.ts) 在修复前复现了转写期间令牌过期、入队后退出登录和缺少原会话信息三个问题。修复后 38 项通过，包括内部请求头、账号停用、用户修改和纲要并发写入。并发用例验证标题任务先锁账号再锁资产，等待停用事务时不占用资产锁。模型请求在事务外执行。

本机使用 Node 26.11.0、pnpm 10.15.1。类型检查、Lint、构建及 2,257 项单元和契约测试通过。隔离 PostgreSQL、Redis、Manticore 集成测试中，`remaining` 组通过 820 项、跳过 14 项，`funasr` 组通过 79 项。调整锁顺序后复测标题、录音处理、资产转写、图片解读、身份和存储 6 个文件，161 项通过，不重复计数。Agent、转写和 OSS 使用替身，未调用付费服务。

## 实现

复用 generation 队列、事务 outbox、租约、Worker 和 Scheduler 恢复机制。任务种类为 `content-asset.generate-title`。同一资产正文版本在资产锁内去重，不重复入队。输入写入现有 task_inputs，原始处理任务携带的会话 ID 和鉴权方式均为可选字段。

复用 AiTemplateAgentClient 的非流式 `/internal/v1/ai-template-runs`，要求简洁且忠于内容的单行标题，最多 80 个 Unicode 码点；内容不足时要求模型仅返回 `NO_TITLE`。去掉首尾空白后精确匹配该标记，Worker 将任务记为成功，保留原标题，跳过资产版本更新和索引刷新。输入剔除图片与 URL，JSON 编码后的正文预算不超过 8,000 字符，满足现有 task_inputs 的 10,000 字符限制。

Agent 未承诺请求去重，发送前持久化 external_state。明确拒绝按任务框架重试；未知网络结果、发送后进程中断或不合法输出不重复发送，任务结束但原标题和已就绪正文保留。没有真实模型调用或新增供应商配置。

[迁移 0081](../../migrations/0081_content_asset_titles.sql) **仅扩展 tasks 的任务类型 CHECK 约束**。不改 content_assets、不新增表或字段、不新增物理外键。未在开发或线上数据库执行。上线应先迁移并更新 Worker/Scheduler，再启用新的处理回调。

## App 与调用图证据

只读核对本地 App `535fcb20f09942b7fc6d4d5c718d602d5e1e4ba3`：

- `lib/features/home/data/cd_photo_asset_import.dart:11,58` 定义并发送“图片笔记”。
- `lib/features/cd_record_card/cd_record_card_sync.dart:186–197,260–269` 以 file.filename 为 recordingKey 和默认归档标题，上传原文件时按实际音频格式补齐或替换扩展名。

因此这两个入口沿用当前请求即可参与自动命名，无需改成空标题。本次未修改 App。

首次写入前用当前工作树 CodeGraph 核对 saveImageInterpretation、finishAudioTranscription 的调用与下游。图中图片动态调用未完整覆盖，额外核对 file-extraction.ts 的实际调用；录音入口包含 FunAsrStore.record 与 publishVoiceprintTranscript。改后再次复查命名函数的调用方，只有两处成功回调。

## 接口文档

使用 Apifox endpoint-authoring 工作流，在花火AI项目 8965877、有效 main 分支 8771298 读取原条目后更新并回读。

- 539018651：恢复 title 必填及非空校验，说明图片默认名生成。
- 542192140：恢复可省略 title、缺省使用原文件名，说明录音卡命名。
- 541196538：撤掉空标题链接入库与自动命名说明，恢复原行为。
- 539018661：撤掉空标题方案说明，记录生成期间编辑会使旧结果失效。

没有新增接口条目。HTTP 状态、鉴权、响应结构与流式行为不变。

## 验证

TypeScript 全项目检查、构建与改动文件 ESLint 通过。7 个集成文件共 122 项通过（新增标题用例 20 项）；7 个相关单元测试文件共 61 项通过，标题用例从 2 项增加到 3 项后单独复跑确认，没有重复计数。

使用 Node 26.11.0、pnpm 10.15.1。真实隔离 PostgreSQL 17.9、Redis 7.4.8；Agent 和 OSS 使用本地替身，图片解读、ASR 结果用合成回执验证发布衔接，不代表真实模型效果验收。录音归档、普通资产、视频原标题回退及原有 ASR 回归一并执行。测试覆盖默认名和自定义名、内容未就绪、会话缺失、重复回调、跨账号、改名/改回/删除恢复/改正文、模型拒绝/无效输出/未知结果和 Worker 恢复。确认业务物理外键为 0。

沿用独立测试容器的官方隔离与清理逻辑，用临时脚本将发布演练替换为新库完整迁移后执行选定测试；未读取开发库凭据，结束只清理本轮容器，不删除持久卷。临时脚本已移除。

原开发分支曾因旧发布清单报 RELEASE_REHEARSAL_PLAN_MISMATCH。本发布候选已按真实成功基准重建清单，正式升级演练从 0080 到 0081 及重复执行通过，旧任务类型按 API/Worker 原权限写读通过。

## 测试发布候选

基于 test 实际成功版本 fe75300c3656a217bf71ea52e488256f2841438e，发布运行 51269818250。该次只更新 H5，当前控制版本 0c5991312b8b9d0da0903089c9eef606dc7ed7b0。候选保留最新 test 代码，手工适配 Worker 绑定、任务框架与共享 Service 的上下文差异，不带入旧本地分支的业务差异。迁移按目标链改为 0081，保留 0068 引入的 chat.agent-reply 种类。配置无需手动调整。目标逐角色镜像与真实账本由受保护部署入口再次核对，失败则不写库。

发布候选检查：完整类型检查、ESLint、Server/Admin/H5 构建通过。单元/契约共 2068 项通过，其中 4 项因首次与 build 并行而暂时缺少 dist，构建完成后单独复验通过。新版 test 文件资产必须配置全文存储，移入的无关类型用例改为合法空草稿后，标题及零外键用例 24 项通过。模型全部使用替身，未调用真实付费能力。


## 手机录音及自动纲要修复（2026-12-23）

基准为已成功部署的 a97f09e2，回执运行 51281715920。首页 audio 资产中匹配 `^recording_[0-9]{13}_[A-Za-z0-9]+$` 的默认标题，在转写完成后加入现有标题队列。内录、外录共用该路径；录音卡继续限定原标题等于有效原音文件名。普通自定义音频标题不参与。

本机只读 App 参照 535fcb2：cd_recording_controller.dart:541/545 区分录制方式，cd_inspiration_store.dart:359 生成 recording_毫秒时间戳_临时目录标识，cd_audio_entry_upload.dart:71 以同一方法创建音频。该参照的 sourceKind=recording 已过时；实际 Server 和 Apifox 使用 home_upload，本次不恢复旧枚举，不改 App。

标题执行前及写回前读取现有任务输入中的预期资产版本。只有系统自动采用纲要、且任务旧版本恰好等于采用前版本时，才在同一事务推进该版本。用户改名、改回默认名、正文变更、删除恢复仍令旧结果失效，不被后续系统纲要重新激活。模型生成中自动采用纲要也可正常写回标题。

0082 仅授予 API/Worker 对 task_inputs.body 的列级 UPDATE 权限，用于推进版本保护；没有新增表/列，没有历史资产回填。旧任务载荷兼容，旧执行器最多保守跳过竞争结果。服务更新 Worker→Scheduler→API→Admin，H5 保持。

验证：完整 typecheck、lint、Server/Admin/H5 build 通过；标题单元 3 项及真实隔离 PostgreSQL/Redis/Manticore 集成 59 项通过（标题 29、处理 22、ASR 5、零外键 3）。新增测试覆盖两种手机录制入口的共同载荷、录音卡、非默认标题、纲要在排队/模型运行期间完成、用户在纲要前后改名与改回默认名。真实权限下运行自动采用，不使用超级用户代替 Worker 写回。官方隔离升级演练 81→82、重复执行通过，临时选定测试脚本保留演练和容器归属清理，执行后移除。外部模型使用替身，尚未实际手机端效果验收。

补充回归：旧纯文本任务输入与标题 JSON 输入共存时，只解析标题任务。新增夹具最初排队且缺少 outbox，导致已有 Scheduler 恢复用例触发权限错误；改为本用例所需的终态旧任务后，标题 29 项复验通过。Apifox 项目 8965877/main 的既有创建、录音卡归档、编辑条目已仅更新说明并回读一致；接口结构、鉴权和错误码不变。

并行发布协调：后台录音卡 SN 改动 #467 已成功部署 d91afca3（运行 51286336404），本修复合入该版本并以其作为最终基准。唯一冲突 scripts/release/plan.json 保留本修复清单并更新实际成功基准，后台代码及其证据全部保留。

并发补强：标题校验先取得资产锁，再用新语句读取任务版本，避免等待系统纲要提交时沿用旧快照。新增真实 PostgreSQL 阻塞事务用例：首次使用具体 SQL 文本匹配未观察到阻塞，改为数据库 pg_blocking_pids 精确核对持锁事务；去掉超出项目 TS lib 的 Promise.withResolvers 后，标题最终 30 项通过。累计相关集成 60 项通过。

## 内容不足时保留原标题（2026-12-23）

以 #474 实际部署的 24138129 为基准，Worker 使用 `NO_TITLE` 表示无法提炼主题。回归用例核对提示词、单次调用、任务成功、空错误码、原标题和 etag。类型检查、Lint、构建、隔离升级与重放（82 → 82）通过。沿用官方隔离脚本并限定标题测试，真实 PostgreSQL、Redis、Manticore 环境下集成 31 项、单元 3 项通过，Agent 使用替身。未调用真实模型。

## 录音卡原始名称（2026-12-24）

API 回调和 Worker 轮询、声纹处理成功后均通过 finishAudioTranscription 调用 enqueueAssetTitle。保留有效原音匹配，另将标题按 UTF-8 编成 Base64URL，精确比较 recordingSourceId 的第二段。标题恰好等于 recordingKey 时视作默认标题，单纯去掉文件扩展名不构成匹配。任务协议、版本保护和原文件名不变。不回填历史录音。

回归覆盖无后缀设备名与 .mp3 上传文件、长 Unicode 记录名、与文件主名相同但不同于记录键的自定义标题。使用隔离 PostgreSQL、Redis 和本地 Agent、OSS 替身，不调用真实模型。Apifox 归档条目 542192140 已更新并回读。

测试候选在 62dd7da2 上执行类型检查、Lint、构建和 3 项标题单元测试。隔离升级演练 87 → 87，无新增迁移，重复执行为空。34 项标题与 44 项存储归档集成测试通过。开发分支旧清单的 0074 / 0081 不一致未带入测试候选。
