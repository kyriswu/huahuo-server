# 声纹登记、匹配与转写关联验收

## 连接和运行角色

API 和 Worker 共用 `default.speaker_voiceprint`。Zilliz 的 HTTPS 地址 `ZILLIZ_ENDPOINT` 与私有 `ZILLIZ_TOKEN` 要成对配置。两项都留空时，才读取自建 Milvus 的配置。服务使用已加载的集合。需要显式初始化时，可以用 `pnpm voiceprint:prepare` 核对字段、索引和一致性，并准备缺失的结构。

启用关联时，在 API 和 Worker 同时设置 `VOICEPRINT_ASR_ENABLED=true`，两端填写相同的 `VOICEPRINT_BASE_URL`、`VOICEPRINT_API_TOKEN` 以及经目标设备录音标定的 `VOICEPRINT_THRESHOLD` 和 `VOICEPRINT_MARGIN`。App 录入要求 API 和 Worker 同时配置阿里云 OSS、模型、阈值、分差和 Milvus，授权版本保持一致。设置 `VOICEPRINT_ASR_ENABLED=false` 时仍可录入、重录和清理样本。录入调用方确认授权后传入当前 `VOICEPRINT_CONSENT_VERSION`，默认 `v1`。

## Worker 派工

录入和转写后的匹配共享声纹推理服务。Worker 在 PostgreSQL 中领取任务。两类都在排队时，每派出 4 次录入就派出 1 次匹配。同类先到先取，只有一类有待办时可用满空闲名额。每次匹配处理一个说话人并保存进度。需要匹配时先保存 FunASR 原始回执，等整轮结束后一次发布逐字稿和已确认的姓名。

迁移 `0040`、`0041` 后，`VOICEPRINT_ENROLLMENT_WEIGHT` 默认 4，`VOICEPRINT_DISPATCH_CONCURRENCY` 默认 6，两项范围均为 1～32。Worker 共享数据库中的在途限额，初始 2，实际取共享限额和本进程配置上限的较小值。繁忙时限额减半，最低 1。用满名额并成功完成任务后，每 15 秒最多增加 1 个名额。调度顺序独立于 Pod 数量。

容量不足按服务的 `Retry-After` 退避。录入依赖故障保留任务 ID 和样本引用，按指数退避重试，延迟上限两分钟，首次故障超过一天后上限十五分钟。匹配在整轮 60 秒预算内保留已确认结果及进度，同一转写中失败的说话人排到其余说话人之后补试。用户撤权、无效录入按业务规则收尾。重试原因记录于 `task_attempts.error_code`。用 `task_oldest_waiting_seconds` 和 `task_pending` 观察积压，持续增加时检查最近的尝试与依赖状态。

发布先滚动 Worker，等待旧 Worker 退出后再滚动 API。只有新版 API 受理并带有等待匹配标记的转写任务会延迟发布（包括视频、链接子任务）。滚动期间已有或由旧 API 受理的未标记任务可直接发布默认逐字稿。本次无需数据库迁移。新版匹配期间原 ASR 任务保持非终态，链接临时音频继续受任务与清理器保护。旧版已固定的音频在匹配终态后仍按原规则释放。全面回退前排空新版正在等待匹配的 ASR 任务，避免旧 Worker 提前结束未发布正文的任务。

## 匹配结算与逐字稿发布（2026-12-18）

开启自动声纹识别、存在已授权模板且能提取独讲片段时，签名回调和查询兜底在保存原始回执的同一事务创建 `voiceprint.match-transcript`。没有候选模板或没有可匹配片段时，直接发布默认逐字稿。

匹配排队、执行和重试共用自匹配任务创建起的 60 秒预算。ASR 原任务续跑每次最多等待 2 秒，提供方结果确认后释放 ASR 算力。匹配过程中资产正文保持 `processing`，逐字稿尚未发布。每位已确认的说话人结果先保存到 `funasr_jobs.speaker_links`。当匹配结束或到达预算，原 ASR Worker 复核资产版本和归属，原子发布正文、逐字稿及姓名，同时推进资产版本和后续任务。

超时的内部匹配任务记录 `VOICEPRINT_MATCH_TIMEOUT` 并使在途尝试失权。已确认姓名照常发布，其他说话人保留原编号和空 `speakerName`。全部未命中、推理故障或队列暂停也允许转写任务成功。错过预算的结果不能再写回已发布逐字稿。链接导入的 ASR 子任务同样等匹配结算后才释放父任务。已保存的原始回执仍用于上游消费确认，ACK 故障期间匹配结束即可发布正文。

## App 声纹管理（2026-12-11）

客户端使用 Bearer 登录态。所有写请求需要 `Idempotency-Key`，同一操作重试时复用原键。重录、改名和删除还要通过 `If-Match` 传入名单中的 `version`，版本冲突时返回 412，重新读取名单后再操作。

| 请求 | 请求体和结果 |
| --- | --- |
| `GET /api/v1/voiceprints` | 返回 `eligible`、`enabled`、`effective`、`count`、`limit` 和 `items`。人物包含 `personId`、`isSelf`、`displayName`、`version`。 |
| `PATCH /api/v1/voiceprints/settings` | 提交 `{enabled}`，返回保存的偏好和实际生效状态。关闭后保留模板。 |
| `POST /api/v1/voiceprints/enrollments` | 提交 `{resourceId, consentVersion, isSelf, displayName}`。本人可省略名称，默认为“我”。 |
| `POST /api/v1/voiceprints/:personId/enrollments` | 提交 `{resourceId, consentVersion}`。成功后保留人物 ID、名称及本人标记，递增版本。 |
| `PATCH /api/v1/voiceprints/:personId` | 提交 `{displayName}`，返回更新后的人物。名称去掉首尾空白后为 1 至 128 个字符。 |
| `DELETE /api/v1/voiceprints/:personId` | 撤销人物各模型的模板并移出名单，返回 `personId` 和剩余人数。 |

1. 每个账号最多 5 人，其中本人最多 1 人。已登录的有效账号均可管理声纹，列表中的 `eligible` 固定返回 `true`。无会员记录的账号首次打开开关时，沿用已有的免费账号记录初始化逻辑保存偏好。
2. 先通过 `POST /api/v1/media/upload-token` 上传独立音频，再调用 `POST /api/v1/media/uploads/:uploadId/complete`。使用当前账号新完成上传的 `resourceId` 提交录入。音频上限 7 MiB，模型返回的总时长需为 10 至 60 秒，有效语音至少 5 秒。
3. 新增和重录返回 HTTP 202 及 `data.task`。通过 `GET /api/v1/tasks/:taskId` 查询，或用 `POST /api/v1/tasks/:taskId/cancel` 取消。成功后刷新名单。临时故障由 Worker 自动重试，任务最终失败或取消后重新上传样本发起新任务。
4. 声纹任务的 Worker 调用 CAM++ 提取 192 维向量并写入 Milvus。提交前复核任务、账号、授权、人数和人物版本。人物变更、模板生效与任务成功在同一 PostgreSQL 事务中提交。重录失败或取消时旧模板继续生效。专用样本不能作为普通资产读取或复用，任务结束后由 `maintenance` 释放引用并提交存储删除任务。
5. `effective` 要求用户开启、系统开启关联，并能读取当前模型和授权版本下的候选模板。FunASR 转写完成后按独讲区间匹配，确认每个关联前再次核对名单和权限。匹配结算后为本次转写的未命名分段填写已确认的 `speakerName`。手动名称优先，未命中或依赖异常时保留原发言人编号，历史资产沿用既有结果。

### App 录入质量与提示（2026-12-18）

新增和重录共用时长校验。Worker 传入 `X-Voiceprint-App-Sample: true`，声纹服务按 16 kHz 单声道解码后的采样数校验 10～60 秒，含两端。超出 60 秒的样本在推理前拒绝。Worker 复核返回的总时长及有效人声时长。有效人声至少 5 秒，人声削波比例不得超过 2%，分段最低余弦相似度不得低于 0.20。

新手引导、设置页新增和重录共用 App 的 `CDVoiceprintRecordingPage`。原版本 `a5af969d` 在 14 秒自动停录。配套的 App 修改将自动停录延至 59 秒，给停录和 AAC 封装预留 1 秒。用户随时可以手动停录，满 10 秒才提交，最后 10 秒显示倒计时。

信噪比 `snrDb` 与人声平均音量 `speechRmsDbfs` 仅用于观测。参考阈值分别为 10 dB（推荐 15 dB）和 -40 dBFS。SNR 用 500 ms 以上的 VAD 非人声帧估计背景噪声，无足够背景样本时记录 `null`。可在声纹服务日志筛选 `voiceprint.enrollment.quality`，通过 `traceId` 与任务日志关联。真实设备阈值需通过独立样本标定。

录入或重录的质量问题从 `GET /api/v1/tasks/:taskId` 的 `data.task.error.code` 获取，任务处于 `failed`，`retryable` 为 `false`，重新录制后提交新样本。

| 错误码 | 原因 |
| --- | --- |
| `VOICEPRINT_DURATION_INVALID` | 解码音频总时长不在 10～60 秒范围 |
| `VOICEPRINT_SPEECH_SHORT` | 有效人声不足 |
| `VOICEPRINT_CLIPPED` | 削波导致录音失真 |
| `VOICEPRINT_INCONSISTENT` | 不同语音分段的声纹特征差异过大 |
| `VOICEPRINT_AUDIO_TOO_LARGE` | 音频超出大小限制 |
| `VOICEPRINT_AUDIO_INVALID` | 文件无效或旧服务的通用音频错误 |

App 在新增任务成功且名单只有一人、识别开关关闭时提示是否开启自动识别。用户确认后调用已有 `PATCH /api/v1/voiceprints/settings`。用户暂不开启或开关请求失败时，已成功录入的人物仍然可在设置页管理。替换录入直接保留原有开关偏好。

### 表结构

| 位置 | 用途 |
| --- | --- |
| `account_memberships.voiceprint_enabled` | 迁移 `0032` 新增，默认关闭，独立于实时会员资格。 |
| `voiceprint_people` | 迁移 `0032` 新增，按账号和人物记录本人标记、名称、版本、授权版本及时间。每个账号最多一个本人。 |
| `tasks` | 迁移 `0032` 扩展账号任务约束，允许 `voiceprint.enroll`。复用任务输入、事件与资源引用。 |
| `voiceprint_templates` | 沿用 `0031` 的模板状态和索引。缺少人物或当前授权记录的模板不参与自动识别。 |
| Milvus `default.speaker_voiceprint` | 沿用已有集合存放向量。PostgreSQL 不保存向量或向量密文。 |

## 内部入口

下列路径沿用受信任的网关身份和数据库会话校验。音频通过当前账号的已完成上传或已就绪 Resource 读取。登记的模板进入该账号的匹配名单，每个模型最多五位人物。

| 请求 | 用途 |
| --- | --- |
| `PUT /internal/v1/voiceprints/:personId`，请求体为 `{resourceId, consentVersion}` | 用 CAM++ 模型登记模板。同一账号、人物和模型的模板以最后一次成功登记为准。 |
| `POST /internal/v1/voiceprints/match`，请求体为 `{resourceId, personIds?}` | 在该账号已登记的候选中匹配。低分、打平、名单变更或缺少有效模板时返回 `unknown`。 |
| `DELETE /internal/v1/voiceprints/:personId` | 撤销该账号下此人物各模型版本的模板。后续匹配立即排除该人物。在途登记失效时返回 `409 VOICEPRINT_ENROLLMENT_SUPERSEDED`。 |

迁移 `0031` 在 PostgreSQL 中记录生效名单和登记状态，向量留在 Milvus。切换前登记过的模板如需继续使用，应重新登记。撤销接口也会按账号和人物清理旧格式模板。已撤销、已替换或写入超时的向量由启用了声纹且消费 `maintenance` 队列的 Worker 清理。仅启用 API 时，同一人物的后续登记和撤销也会重试清理。

FunASR 回执持久化时选取独讲片段，Worker 比对当前账号已登记的声纹，并分次保存已确认的关联。匹配结束后，录音资产的关联保存为逐字稿的 `speakers[].personId` 和分段 `speakerName`，链接音频继续使用任务的 `speaker_links`。FunASR 原始回执供追溯。说话人信息不足或识别依赖暂时不可用时，转写仍可正常完成。

Compose 的 Worker 将录音暂存在挂载于 `/tmp` 的本机磁盘卷。每个处理流程退出时清理自己的暂存目录。

## 隔离联调

运行 `pnpm test:integration --milvus --voiceprint`，用隔离 PostgreSQL、Redis 和 Milvus 测试 App 录入。OSS、CAM++ 和 FunASR 使用替身，转写流程的向量存储也使用替身。去掉 `--milvus` 可使用向量存储替身复测 App 录入。两种模式各通过 15 项，覆盖 10 秒及 15 秒边界、重录、任务取消、会员过期、并发、跨模型删除、事务回滚、写入回执丢失、清理重试和保留手工名称。迁移从 `0031` 升到 `0032` 后重复执行无待处理项，运行角色权限、索引和零物理外键检查通过。

启动本机 CAM++ 服务。给本机终端设置指向回环地址的 `TEST_VOICEPRINT_BASE_URL`，通过环境变量注入测试用 `VOICEPRINT_API_TOKEN`。将有权使用的样例放入同一目录，文件名为 `enroll.wav`、`speaker1_b_cn_16k.wav`、`speaker2_a_cn_16k.wav` 和 `asr.wav`。运行 `pnpm test:integration --milvus --voiceprint-fixtures=/path/to/fixtures` 会启动隔离 PostgreSQL、Redis 和 Milvus，覆盖回调、轮询、回调与 HTTP 410 交错、回调在超时收尾时落库四条路径。模型和 Milvus 使用真实服务，FunASR 回执使用替身。

### App 录入时长验收（2026-12-28）

声纹服务 23 项测试、Worker 18 项单元测试和 32 项声纹集成测试通过。集成测试使用隔离 PostgreSQL、Redis、Manticore 和 OSS、Milvus、推理服务替身，验证 10 秒新增、60 秒重录成功以及 60.001 秒拒绝后保留旧模板。

本机使用真实 FFmpeg、WebRTC VAD 和 CAM++ 模型，将公开测试语音循环至 60 秒后提交 `POST /v1/embeddings`。返回 HTTP 200，解码时长 60000 毫秒，有效语音 57980 毫秒，向量为 192 维。增加一个采样点后返回 HTTP 422 和 `invalid_duration`。

按 App 采集参数（48 kHz 单声道、AAC-LC、128 kbps）将同一测试语音编码为 59 秒 M4A。样本 959097 字节，声纹服务解码得到 59000 毫秒，成功提取 192 维向量。App 的 132 项相关 Flutter 测试通过，覆盖手动提前结束、超过原 14 秒仍在录音、第 59 秒自动提交、重录和退出。录音器和上传使用替身。

已回读核对 Apifox 花火AI 主分支的[新增录入](https://app.apifox.com/project/8965877/apis/api-547233796)、[重新录入](https://app.apifox.com/project/8965877/apis/api-547233805)和[任务详情](https://app.apifox.com/project/8965877/apis/api-544708995)说明。先发布声纹推理服务和 Worker，再发布延长计时的 App。

隔离 PostgreSQL 和 Redis 回归用例使用可暂停的向量存储替身，验证无效重试后原登记仍可成功，以及撤销并清理以后才落下的向量能被补清理。初版迁移演练从 0030 升到 0031，重复执行无待处理迁移，运行角色权限和零物理外键检查通过。

## 测试环境分阶段发布

首阶段只部署代码及 `0032`。在 API 与 Worker 的实际环境中确认模型地址为空、自动关联关闭，迁移前检查旧结构和历史任务。模型未配置时录入请求返回 `503 VOICEPRINT_SERVICE_UNAVAILABLE`，样本未被认领，也不投递新任务。测试 ACK 先更新 Scheduler 并等旧调度实例退出，再更新 Worker、API 和 Admin，保留 H5。部署后启用录入需要另行核对模型、集合、授权和阈值。隔离真实 Milvus 专项补测上述关停行为后通过 16 项，配置脚本的 8 组用例通过。

## 初版测试记录

- 在 Dedicated-01 的 `default.speaker_voiceprint` 上使用真实 Milvus、CPU CAM++ 模型及模型发布方的公开录音。隔离 PostgreSQL、Redis 和临时 Resource 支撑 API 与 Worker 全程运行。登记、同人识别、异人拒识、跨账号 Resource 和模板隔离、撤销后的拒识均通过。复测后强一致性查询确认集合为 0 条。
- 以签名回调和轮询回执分别驱动 ASR，两个用例均把正确的 `personId` 写入逐字稿，并保留未命中的说话人编号。FunASR 转写回执由测试替身提供。测试使用的阈值只用于公开录音夹具。
- 构建 Server 测试镜像。镜像中的解码器在只读、无网络容器里对 WAV 和 M4A 均输出了预期的 16 kHz 拼接片段。ARM64 隔离推理容器在 512 MiB 上限时发生过 OOM，最终联调使用 1 GiB 上限。以上验证在隔离应用实例中完成。
