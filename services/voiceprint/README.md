# 花火声纹推理服务

CPU 内网服务。花火 Server 认领当前账号的 OSS 音频后，将短音频字节交给服务。模型在进程启动时校验 SHA-256 并预热，运行期间可以完全断网。容器启动两个各自预热模型的进程，每个进程接收一个推理请求。测试 ACK 的 HPA 按 CPU 指标在 1–3 个 Pod 间扩缩容，全部就绪时提供 2–6 个处理槽。账号授权、人物名字、识别开关和模板的加密持久化由调用方管理。

## 内部接口

两个 POST 接口均使用 multipart/form-data，文件字段名为 `audio`，需要 `Authorization: Bearer <内部服务令牌>`。请求总大小上限 8 MiB。支持 WAV、M4A、MP3、AAC、Ogg 和 FLAC，服务端解码为 16 kHz 单声道后检查时长。

| 接口 | 输入 | 输出 |
| --- | --- | --- |
| `POST /v1/embeddings` | 单人登记录音，总时长 10～30 秒，有效人声至少 5 秒。App 录入请求另传 `X-Voiceprint-App-Sample: true`，总时长限定为 10～60 秒 | `modelId`、`dimension`、归一化 `vector`、`durationMs`、`speechMs` |
| `POST /v1/recognitions` | 单人查询音频，总时长最多 30 秒，至少 3 秒被检测为人声，另传文本字段 `options` | `status` 是 `matched` 或 `unknown`，另有 `personId`、`score`、`modelId`、两种时长 |
| `GET /readyz` | 集群就绪探针 | 已预热的模型标识和维数 |
| `GET /healthz` | 集群存活探针 | 进程状态 |

`options` 是 JSON 对象，包含当前账号已授权的 `candidates`、余弦阈值 `threshold` 和前两名最小分差 `margin`。每个人物提交一个对象，字段为 `personId`、登记时返回的 `modelId` 和完整的 192 维 `vector`。名单限制为零到五人，单人名单执行 1:1 核验。两个门槛均为 0 到 1 之间的数，必须由调用方显式传入。需要使用目标录音设备的独立留出集标定。空名单返回 `unknown` 和空分数，同分或达不到门槛时返回 `unknown` 和空人物 ID。

输入质量不合格返回 HTTP 422，包括 `invalid_duration`（App 录入超出 10～60 秒）、`insufficient_audio`、`clipped_audio`、`inconsistent_speaker`、`audio_too_long` 或 `invalid_audio`。窗口间的声音一致性只能排除一部分串音。模型或预处理标识不匹配返回 409。超出请求大小返回 413，上传超时返回 408，令牌无效返回 401，推理槽位忙返回 429 并提供 `Retry-After`。

## 录入质量观测

每份通过解码长度上限检查的录入样本在推理前输出一条 INFO 日志 `voiceprint.enrollment.quality`，包含 `traceId`、`appSample`、`durationMs`、`speechMs`、`nonSpeechMs`、`snrDb` 和 `speechRmsDbfs`。使用相同的 WebRTC VAD 20 ms 分帧，取人声帧的均方幅度计算 RMS dBFS，以非人声帧估计噪声功率，再从人声帧总功率中扣除噪声功率估计 SNR。计算采用 16 位 PCM 的 1 LSB 功率下限。非人声不足 500 ms 时 SNR 为 `null`，没有人声时两项均为 `null`。日志中的 `traceId` 可关联 Server 的录入任务，连续语音和设备降噪会影响估计值。

先观察 SNR 10 dB（推荐 15 dB）和 RMS -40 dBFS 附近的样本及实际识别效果。两项指标只记录，录入通过条件继续使用时长、有效人声、削波和声纹分段一致性。识别请求沿用原有条件。可从声纹服务 Pod 日志按事件名筛选，日志仅包含追踪标识和标量统计。

## 本地复核

在此目录准备 Python 3.12 和 FFmpeg。使用独立虚拟环境安装依赖。

```sh
python -m pip install -r requirements.txt 'httpx==0.29.0'
python -m unittest discover -v
```

真实模型测试另需执行 `python model_lock.py /tmp/huahuo-voiceprint.onnx`，设置 `VOICEPRINT_MODEL_PATH` 为模型路径，并设置 `VOICEPRINT_SMOKE_ENROLL`、`VOICEPRINT_SMOKE_SAME`、`VOICEPRINT_SMOKE_OTHER` 为有权使用的登记、同人异句和异人音频路径，随后运行 `python -m unittest -v test_smoke`。模型来源和授权声明见 [MODEL-NOTICE](MODEL-NOTICE)。

从本目录执行 `docker build -t huahuo-voiceprint:local .`。本机测试可向环境变量 `VOICEPRINT_API_TOKEN` 注入临时令牌，然后启动：

```sh
docker run --rm --read-only --tmpfs /tmp:rw,nosuid,nodev,size=32m \
  -e VOICEPRINT_API_TOKEN -p 127.0.0.1:8000:8000 huahuo-voiceprint:local
```

Node01 可在同一个 Dockerfile 选择北京构建源：

```sh
docker buildx build --platform linux/arm64 --build-arg VOICEPRINT_BUILD_SOURCE=beijing .
```

普通构建沿用 Docker Hub、Debian、PyPI 和 GitHub Release。北京配置从同摘要的 Python 镜像、阿里云 HTTPS Debian/PyPI 镜像及 HF 固定修订下载。APT 沿用基础镜像的 Debian 签名密钥；两种构建都按 `requirements-linux.lock` 的 PyPI 发布 SHA-256 核验 Linux wheel，并按相同 SHA-256 核验 CAM++ 模型。模型下载遇到暂时性网络错误重试一次，模型阶段最多等待 180 秒。APT 索引更新、FFmpeg 安装和 pip 安装上限分别为 3、15、5 分钟；APT 缓存按架构与来源隔离，连接超时 20 秒且最多再试一次。失败可从 BuildKit 对应步骤定位。

## 测试 ACK

发布单位为本服务目录。Node01 从通过 CI 的测试提交构建镜像，向已有测试 ACR 仓库推送独立标签，ACK 按镜像 digest 更新 `ns-applications/huahuo-voiceprint`。部署清单使用常驻 CPU 节点池、只读根文件系统、内存临时卷和 ClusterIP。网络策略仅允许同命名空间的 Server API、Worker 访问，禁止 Pod 出站。`huahuo-voiceprint` Secret 中的 `VOICEPRINT_API_TOKEN` 由测试环境管理。

上线后先核对 Deployment 的镜像 digest、Ready 副本及无令牌时的 401，再用公开样本验证内部登记和同人、异人比对。该服务可由业务侧独立接入；FunASR 转写结果的人名关联需要独立的名单传递与模型兼容性验证。

模型执行期间，每个进程独立计时。单次推理持续 25 秒时该进程的就绪和健康探针返回 503，45 秒时进程退出，由 Uvicorn 的多进程管理器或容器重启。正常繁忙与上传等待各自处理。FFmpeg 解码超时返回 503，后台 Worker 可以在原任务上重试。
