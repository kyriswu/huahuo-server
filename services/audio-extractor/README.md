# huahuo-audio-extractor

在 Linux 上提取视频音轨。调用方通过一次 HTTP 请求上传视频并接收音频。Go 处理鉴权、上传和响应，独立的 C17 进程通过 FFmpeg 的 libav 系列库探测、复制或转码音轨。两个进程在同一个容器运行，通过 Unix 域套接字传递文件描述符。媒体处理不需要 GPU。

输入和输出只占用当前请求的临时空间。每次请求启动独立媒体工作进程，临时文件创建后立即解除目录链接，最后一个文件描述符关闭时释放空间。上传、转换、下载或断开连接后，服务不会保留可取回的内容。请求超时、连接中断或 Pod 退出时，调用方保留源视频并重新上传。服务无数据库、任务队列或共享数据卷。

## 本地启动

从仓库根目录进入 `services/audio-extractor`，使用 Docker Compose v2 和 Python 3。以下命令为本地调用方生成随机令牌，已有文件保持原样。

```sh
cd services/audio-extractor
umask 077
python3 - <<'PY'
import json, secrets
with open("clients.json", "x") as f:
    json.dump([{"name": "local", "token": secrets.token_hex(32)}], f, indent=2)
PY
```

Compose 会只读挂载 `clients.json`，容器进程以 `10001:10001` 运行。原生 Linux 宿主机可以通过 `setfacl -m u:10001:r-- clients.json` 为该 UID 单独授予读取权限。Docker Desktop 和 rootless Docker 的 UID 映射可能不同。保持配置私有。

```sh
docker compose up --build -d
docker compose logs --tail=50
curl -fsS http://127.0.0.1:8080/readyz
```

默认只向宿主机回环地址开放端口。Compose 使用 384 MiB 的 `/data` 内存盘，默认同时处理 2 个请求，每个视频最多 64 MiB、输出音频最多 32 MiB。临时文件也计入容器的 2 GiB 内存限制。提高输入或输出上限前，先按并发请求数核对临时空间和进程内存；大文件使用有足够空间的磁盘临时目录。容器启动、停止和替换无需管理命名卷。

## 提取音轨

启动服务后，运行下面的命令。把引号中的路径换成要提取的视频。

```sh
python3 try_audio.py "/path/to/meeting.mp4"
python3 try_audio.py "/path/to/meeting.mp4" --profile wav_16k_mono --track 0
```

脚本使用 Python 3.9+ 标准库，从同目录 `clients.json` 读取第一个调用方，只连接本地服务。它验证音频大小和 SHA-256 后保存到视频旁边，重名文件自动编号。也可以直接发 HTTP 请求。

```sh
python3 -c 'import json; print("Authorization: Bearer " + json.load(open("clients.json"))[0]["token"])' |
  curl --fail --silent --show-error --header @- \
    --form 'file=@meeting.mp4' --form 'profile=wav_16k_mono' \
    --dump-header audio-headers.txt --output meeting.wav \
    http://127.0.0.1:8080/v1/extractions
```

`POST /v1/extractions` 需要 Bearer 令牌、`Content-Length` 和 `multipart/form-data`。使用 `file` 字段上传一个完整视频，其他字段可省略。

| 表单字段 | 行为 |
| --- | --- |
| `file` | 必填。上传 MOV/MP4 或 Matroska/WebM 容器的视频文件 |
| `audio_track` | 从 0 开始对音轨编号。省略时选第一条默认音轨，若无默认标记则选第一条音轨 |
| `profile=auto` | 默认。兼容的 AAC 复制到 M4A，MP3 复制到 MP3，其他受支持音轨转 16 位 FLAC |
| `profile=copy` | 只复制支持封装的 AAC 或 MP3 |
| `profile=wav_16k_mono` | 转为 16 kHz、单声道、16 位 PCM WAV |

成功返回 `200` 和音频二进制。`Content-Type` 表示格式，`Content-Length` 为字节数，`Content-Disposition` 提供文件名，`X-Audio-SHA256` 提供十六进制校验值。已知对齐关系时，`X-Audio-Offset-Ms` 表示音频起点相对视频起点的有符号偏移。该响应头缺省时，偏移未知。调用方应在持久保存前检查长度和校验值。

| HTTP 状态 | 含义 |
| --- | --- |
| `400`、`415` | 请求头或表单无效，或 Content-Type 不适用 |
| `401` | 缺少有效令牌 |
| `404`、`405` | 路径或方法不支持 |
| `408`、`411` | 上传超时，或缺少 Content-Length |
| `413` | 输入或输出超过大小上限 |
| `422` | 选项或媒体无效，例如选定音轨不存在、无法直接复制，或音频时长超限 |
| `503` | 并发已满，或工作进程、临时空间暂时不可用 |
| `504` | 媒体处理超时 |

错误的响应正文为 `{"error":{"code":"…"}}`。容量不足时，同步请求立即失败。调用方可根据错误决定是否重试。成功响应开始后如连接中断，应丢弃不完整的音频并重试原视频。

## 运行参数

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `CLIENTS_FILE` | 必填 | 容器内的调用方 JSON 文件路径，令牌为 16–256 个非空格可见 ASCII 字符 |
| `DATA_DIR` | `/data` | 容器用户可读写的 Linux 本地临时目录 |
| `PORT` | 8080 | HTTP 监听端口 |
| `WORKERS` | 2 | 每个实例从上传到返回音频的在途请求上限，最多 16 |
| `TASK_TIMEOUT_SECONDS` | 300 | 单次媒体处理阶段的超时 |
| `MAX_INPUT_MIB` | 2048 | 单个上传文件大小上限，Compose 默认 64 |
| `MAX_OUTPUT_MIB` | 1024 | 单个音频输出大小上限，Compose 默认 32 |
| `MAX_AUDIO_SECONDS` | 21600 | 音频时长上限 |

`GET /healthz`（存活）、`GET /readyz`（就绪）和 `GET /capacityz`（容量）是集群内部探针。Kubernetes 使用 `/readyz`，监控用 `/capacityz` 识别饱和。服务提供明文 HTTP。跨主机时由已有网关终止 TLS，并匹配请求体、流式传输与超时设置。工作进程依赖 Linux seccomp。

## 容器测试

在 `services/audio-extractor` 运行。仓库根目录的主应用镜像与 Compose 独立于本模块。

```sh
docker build --target test -t huahuo-audio-extractor:test .
docker run --rm --network none huahuo-audio-extractor:test
docker build --target production -t huahuo-audio-extractor:local .
```

测试镜像运行 Go vet、Go 单元测试、合成视频的实际提取和清理验证，以及 C 媒体实现的 ASan 和 UBSan 检查。`Audio Extractor CI` 在原生 Linux ARM64 和 AMD64 runner 上验证测试镜像，并验证生产镜像以非 root、只读根文件系统和有限权限启动。

## 测试 ACK 部署

`deploy/k8s` 提供 `linux/arm64` Deployment 和 ClusterIP。首次部署前确认测试 context、命名空间、获准使用的常驻节点池与节点架构、ACR 镜像拉取权限以及 Secret `huahuo-audio-extractor-clients` 的 `clients.json` 键。已确定发布镜像后按其 digest 填充模板，先执行服务端 dry-run。

模板配置一个副本，滚动发布期间允许临时增加一个副本，并等待新副本就绪再缩减旧副本。节点池需能同时容纳两个 Pod，包括每个 Pod 的 6 GiB 临时存储请求。每个 Pod 有独立的磁盘 `emptyDir`，`/data` 上限 8 GiB，临时存储用量总上限 9 GiB。发布和回退均使用相同的 Secret，音频提取无需卷初始化。集群应用者应通过 Service 验证带令牌的提取、音频长度和 SHA-256。

滚动发布保留可接流量的 Pod。旧 Pod 超过终止宽限时间时，未完成的请求仍可能中断，调用方应重新上传源视频。独立转写所需的音频持久化和提交由调用方处理。
