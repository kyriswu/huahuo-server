# 声纹登记、匹配与转写关联验收

## 连接和运行角色

API 和 Worker 共用 `default.speaker_voiceprint`。Zilliz 使用 HTTPS 的 `ZILLIZ_ENDPOINT` 和私有 `ZILLIZ_TOKEN`。自建 Milvus 沿用现有 `MILVUS_ADDRESS`、`MILVUS_USERNAME`、`MILVUS_PASSWORD` 和 `MILVUS_TLS`。服务运行时直接使用已加载的集合。需要显式初始化时，可以用 `pnpm voiceprint:prepare` 核对字段、索引和一致性，并准备缺失的结构。

在 API 和 Worker 的角色配置中填写 `VOICEPRINT_BASE_URL` 与 `VOICEPRINT_API_TOKEN`，共用经目标设备录音标定的 `VOICEPRINT_THRESHOLD` 和 `VOICEPRINT_MARGIN`。Worker 同时开启 `VOICEPRINT_ASR_ENABLED=true`，并沿用现有的 FunASR 配置。录入调用方确认授权后传入当前 `VOICEPRINT_CONSENT_VERSION`，默认 `v1`。

## 内部入口

下列路径沿用受信任的网关身份和数据库会话校验。音频通过当前账号的已完成上传或已就绪 Resource 读取。登记的模板进入该账号的匹配名单，每个模型最多五位人物。

| 请求 | 用途 |
| --- | --- |
| `PUT /internal/v1/voiceprints/:personId`，请求体为 `{resourceId, consentVersion}` | 用 CAM++ 模型登记模板。对同一账号、人物、模型再次登记会替换模板。 |
| `POST /internal/v1/voiceprints/match`，请求体为 `{resourceId, personIds?}` | 在该账号已登记的候选中匹配。低分、打平、名单变更或缺少有效模板时返回 `unknown`。 |
| `DELETE /internal/v1/voiceprints/:personId` | 撤销该账号下此人物各模型版本的模板。后续匹配立即生效。 |

Worker 在持久化 FunASR 回执后，根据说话人时间戳提取无重叠片段，用同一套模型和判定策略比对。关联保存在逐字稿的 `speakers[].personId`。说话人信息不足或识别依赖暂时不可用时，转写仍可正常完成。写入前会重新核对模板名单和当前逐字稿，保留已编辑的分段。

## 2026-12-11 测试记录

- 在 Dedicated-01 的 `default.speaker_voiceprint` 上使用真实 Milvus、CPU CAM++ 模型及模型发布方的公开录音。隔离 PostgreSQL、Redis 和临时 Resource 支撑 API 与 Worker 全程运行。登记、同人识别、异人拒识、跨账号 Resource 和模板隔离、撤销后的拒识均通过。复测后强一致性查询确认集合为 0 条。
- 以签名回调和轮询回执分别驱动 ASR，两个用例均把正确的 `personId` 写入逐字稿，并保留未命中的说话人编号。FunASR 转写回执由测试替身提供。测试使用的阈值只用于公开录音夹具。
- 构建 Server 测试镜像。镜像中的解码器在只读、无网络容器里对 WAV 和 M4A 均输出了预期的 16 kHz 拼接片段。ARM64 隔离推理容器在 512 MiB 上限时发生过 OOM，最终联调使用 1 GiB 上限。以上验证在隔离应用实例中完成。
