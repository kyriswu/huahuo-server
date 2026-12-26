# 语音转写用量与 Pod 调度

## 转写日志

Server 沿用签名回调和补查交付。转写任务结案时在同一 PostgreSQL 事务中保存状态、用户 ID、资源 ID、原始视频资源 ID、任务 ID 和计时。自动恢复继续使用同一个逻辑任务 ID。历史记录从启用后的首个结案开始。

| 字段 | 口径 |
| --- | --- |
| 音频时长 | FunASR 回传的实际音频长度 |
| 处理耗时 | FunASR 回传的处理时间。腾讯天籁按接单至 Worker 读到结果的间隔统计，包含轮询等待。 |
| 入队到接单 | 创建任务至 Server 得到远端接单凭据，包含排队、申请算力、启动和上传 |
| 总耗时 | 创建任务至 Server 结案 |

没有回执的计时留空。日志只保存业务标识及状态数据。Admin 支持按资源 ID、用户 ID、任务 ID、完成时间和状态筛选。按日期汇总可选择用户，合计成功音频时长和已取得的处理时间。

## 天籁回退原因

在「用量与日志 → 语音转写 → 详情」查看。Admin 接口 `GET /admin/api/v1/asr/transcription-logs?taskId=<任务 ID>` 返回两个独立字段。 `errorCode` 记录最终任务错误，`tianlaiErrorCode` 记录转回算力池的原因。GPU 接手成功时，前者为空，后者保留。选中天籁后，Worker 在提交前检查音频和临时链接。检查失败时回到算力池，提交次数只计实际发起的提交。

| 情况 | 记录内容 |
| --- | --- |
| 提交时收到腾讯云错误码 | 保留原码，例如 `RequestLimitExceeded`。没有可用错误码时记 `TIANLAI_SUBMIT_FAILED` |
| 查询遇到鉴权或参数错误 | 保留腾讯云错误码并回退。其他临时查询错误记录在 Worker 日志，继续轮询 |
| 天籁任务状态 0、1、2、3 | 分别表示等待、执行、成功、失败。状态 3 记 `TIANLAI_TASK_FAILED`，缺失或未知状态记 `TIANLAI_INVALID_STATUS` |
| 超时或提交结果未知 | `TIANLAI_TIMEOUT`、`TIANLAI_SUBMISSION_UNKNOWN` |
| 音频不符合 URL 模式条件 | `TIANLAI_UNSUPPORTED_SIZE`、`TIANLAI_UNSUPPORTED_FORMAT`、`TIANLAI_UNSUPPORTED_DURATION` |
| 公网签名链接生成失败或不可用 | `TIANLAI_URL_UNAVAILABLE` |
| 任务号或结果异常 | `TIANLAI_INVALID_TASK_ID`、`TIANLAI_INCOMPLETE_RESULT`、`TIANLAI_INVALID_RESULT` |
| 处理期间关闭天籁 | `TIANLAI_DISABLED` |

Worker 按任务 ID 记录错误码。临时查询异常没有结构化错误码时记 `TIANLAI_POLL_FAILED`。原始错误正文、签名请求和音频内容不写入这些日志。参见 [腾讯云录音识别结果查询](https://cloud.tencent.com/document/product/1093/37822)。

## Pod 调度

后台入口为「用量与日志 → 语音转写 → Pod 调度」。

「当前 ACK CPU Pod」读取 `ns-applications` 中 `funasr-cpu` 的 Pod，展示调度节点、节点池、状态以及 FunASR 容器的 CPU 和内存。资源申请和上限来自 Pod 配置，使用量来自近期 Kubernetes Metrics 样本。缺少样本时显示「暂无数据」。节点池缩至零后，当前列表为空。

「ACS Pod 历史」展示最近 30 天内首次就绪的 ACS 实例，GPU 和 ACS CPU 使用相同口径。调度器从 Pod 状态读取启动、容器启动和首次就绪时间。正常释放与确认实例消失时写一次结束信息，正在运行的实例以查询时间估算当前存续时长。FunASR 进程继续暴露既有的模型启动指标。

每条记录对应一个选中的 Pod。已交付数从转写日志按分配 ID 查出，口径为已结案且有远端结果的任务。实例突然消失时已落库结果仍计入，未回传结果的尝试无法计数。具体原因以 ACS 实例和事件记录为准。视图用于运营分析，云账单按阿里云计费时间和实例规格结算。 [ACS 计费说明](https://help.aliyun.com/zh/cs/product-overview/product-billing-rules)
