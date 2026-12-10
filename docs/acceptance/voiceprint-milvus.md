# 声纹登记、匹配与转写关联验收

## 连接和运行角色

API 和 Worker 共用 `default.speaker_voiceprint`。Zilliz 的 HTTPS 地址 `ZILLIZ_ENDPOINT` 与私有 `ZILLIZ_TOKEN` 要成对配置。两项都留空时，才读取自建 Milvus 的配置。服务使用已加载的集合。需要显式初始化时，可以用 `pnpm voiceprint:prepare` 核对字段、索引和一致性，并准备缺失的结构。

启用关联时，在 API 和 Worker 同时设置 `VOICEPRINT_ASR_ENABLED=true`，两端填写相同的 `VOICEPRINT_BASE_URL`、`VOICEPRINT_API_TOKEN` 以及经目标设备录音标定的 `VOICEPRINT_THRESHOLD` 和 `VOICEPRINT_MARGIN`。只使用登记和直接匹配时，保持开关关闭，仅给 API 配置模型和 Milvus。录入调用方确认授权后传入当前 `VOICEPRINT_CONSENT_VERSION`，默认 `v1`。

## 内部入口

下列路径沿用受信任的网关身份和数据库会话校验。音频通过当前账号的已完成上传或已就绪 Resource 读取。登记的模板进入该账号的匹配名单，每个模型最多五位人物。

| 请求 | 用途 |
| --- | --- |
| `PUT /internal/v1/voiceprints/:personId`，请求体为 `{resourceId, consentVersion}` | 用 CAM++ 模型登记模板。同一账号、人物和模型的模板以最后一次成功登记为准。 |
| `POST /internal/v1/voiceprints/match`，请求体为 `{resourceId, personIds?}` | 在该账号已登记的候选中匹配。低分、打平、名单变更或缺少有效模板时返回 `unknown`。 |
| `DELETE /internal/v1/voiceprints/:personId` | 撤销该账号下此人物各模型版本的模板。后续匹配立即排除该人物。在途登记失效时返回 `409 VOICEPRINT_ENROLLMENT_SUPERSEDED`。 |

迁移 `0031` 在 PostgreSQL 中记录生效名单和登记状态，向量留在 Milvus。切换前登记过的模板如需继续使用，应重新登记。撤销接口也会按账号和人物清理旧格式模板。已撤销、已替换或写入超时的向量由启用了声纹且消费 `maintenance` 队列的 Worker 清理。仅启用 API 时，同一人物的后续登记和撤销也会重试清理。

Worker 在持久化 FunASR 回执后，从独讲区间提取片段，再比对当前账号已登记的声纹。录音资产的关联保存为逐字稿的 `speakers[].personId`，链接音频单独保存到任务的 `speaker_links`。FunASR 原始回执供追溯。说话人信息不足或识别依赖暂时不可用时，转写仍可正常完成。保存关联前会核对名单和逐字稿，保留已编辑的分段。

Compose 的 Worker 将录音暂存在挂载于 `/tmp` 的本机磁盘卷。每个处理流程退出时清理自己的暂存目录。

## 隔离联调

启动本机 CAM++ 服务。给本机终端设置指向回环地址的 `TEST_VOICEPRINT_BASE_URL`，通过环境变量注入测试用 `VOICEPRINT_API_TOKEN`。将有权使用的样例放入同一目录，文件名为 `enroll.wav`、`speaker1_b_cn_16k.wav`、`speaker2_a_cn_16k.wav` 和 `asr.wav`。运行 `pnpm test:integration --milvus --voiceprint-fixtures=/path/to/fixtures` 会启动隔离 PostgreSQL、Redis 和 Milvus，覆盖回调、轮询、回调与 HTTP 410 交错、回调在超时收尾时落库四条路径。模型和 Milvus 使用真实服务，FunASR 回执使用替身。

隔离 PostgreSQL 和 Redis 回归用例使用可暂停的向量存储替身，验证无效重试后原登记仍可成功，以及撤销并清理以后才落下的向量能被补清理。迁移演练从 0030 升到 0031，重复执行无待处理迁移，运行角色权限和零物理外键检查通过。

## 初版测试记录

- 在 Dedicated-01 的 `default.speaker_voiceprint` 上使用真实 Milvus、CPU CAM++ 模型及模型发布方的公开录音。隔离 PostgreSQL、Redis 和临时 Resource 支撑 API 与 Worker 全程运行。登记、同人识别、异人拒识、跨账号 Resource 和模板隔离、撤销后的拒识均通过。复测后强一致性查询确认集合为 0 条。
- 以签名回调和轮询回执分别驱动 ASR，两个用例均把正确的 `personId` 写入逐字稿，并保留未命中的说话人编号。FunASR 转写回执由测试替身提供。测试使用的阈值只用于公开录音夹具。
- 构建 Server 测试镜像。镜像中的解码器在只读、无网络容器里对 WAV 和 M4A 均输出了预期的 16 kHz 拼接片段。ARM64 隔离推理容器在 512 MiB 上限时发生过 OOM，最终联调使用 1 GiB 上限。以上验证在隔离应用实例中完成。
