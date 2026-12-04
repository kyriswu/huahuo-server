# huahuo-audio-extractor

Go 服务进程和独立的 C17 工作进程组成的 Linux 音轨提取服务。调用方上传完整视频，异步获取一条音轨。C 工作进程直接使用 FFmpeg 的 libav 系列库，不依赖 GPU 或 FFmpeg 命令行工具。当前版本只提供提取服务，`huahuo-server` 和 FunASR 的业务接入需要单独实现。

## 进程分工

```text
调用方 ── HTTP ──► extractor-api (Go) ─── SQLite 任务、待发通知、持久卷
                       │
                       │ Unix 域套接字，发送任务和两个文件描述符
                       ▼
                 extractor-worker (C17) ─── libav 探测、复制或转码、输出检查
```

上传时 Go 逐块写入持久卷，完整保存输入并提交任务后返回 202。C 工作进程直接从同一文件读取数据，只能读输入、读写本次输出。Go 接收元数据、校验并发布结果，管理下载、ACK 和 HTTPS 回调。两个进程在同一容器运行，媒体数据无需通过 IPC 复制。Go 的 SQLite 驱动通过 cgo 链接系统 SQLite，媒体库只链接到 C 工作进程。

## 在仓库中构建

从 huahuo-server 根目录构建时，使用模块目录作为 Docker 构建上下文。

```sh
docker build --target production -t huahuo-audio-extractor:local services/audio-extractor
```

根目录的主应用镜像和 Compose 不包含本服务。若已从旧的独立目录启动本地实例，可继续使用它。迁移时保留原配置，停掉旧实例并确认 Compose 项目名和命名卷一致，避免覆盖凭据或丢失待领取的音频。

## 本地启动

需要 Docker Compose v2 和 Python 3。先从 huahuo-server 根目录执行 `cd services/audio-extractor`。本文所有命令在本模块目录执行。首次启动时创建调用方配置。下面的命令生成随机令牌，不在终端显示，也不会覆盖已有文件。

```sh
umask 077
python3 - <<'PY'
import json, secrets
with open("clients.json", "x") as f:
    json.dump([{"name": "local", "token": secrets.token_hex(32)}], f, indent=2)
PY
```

Compose 会将 `./clients.json` 只读挂载到容器。容器用户为 `10001:10001`，必须能读这个文件。在原生 Linux 上，若宿主机用户不是 UID 10001 且未使用用户命名空间映射，可以用以下命令给该 UID 单独授权。Docker Desktop 或 rootless Docker 的权限映射可能不同，可先启动并检查日志。

```sh
setfacl -m u:10001:r-- clients.json
```

不要把配置提交到仓库，也不要给所有用户开放读取权限。生产环境应通过密钥管理系统挂载配置，检查挂载文件的权限和容器 UID 映射。

```sh
docker compose up --build -d
docker compose logs --tail=50
curl -fsS http://127.0.0.1:8080/readyz
```

默认只向宿主机回环地址开放端口。启动需要可写且独占的数据卷。按默认大小限制，空队列接收第一个上传需要至少约 **3 GiB + 64 MiB** 可用空间。`docker compose down` 会保留命名卷。不要使用 `down -v` 删除仍含任务或音频的数据卷。

## 用本地视频试跑

启动服务后，在项目目录运行下面的命令。把引号中的路径换成自己的视频路径。macOS 可在终端输入 `python3 try_audio.py `，然后从 Finder 拖入视频并按回车。

```sh
python3 try_audio.py "/path/to/meeting.mp4"
python3 try_audio.py "/path/to/meeting.mp4" --profile wav_16k_mono --track 0
```

脚本使用 Python 3.9 或更新版本，无需安装额外依赖。它从同目录的 `clients.json` 读取第一个调用方的令牌，只连接 `127.0.0.1:8080`。视频目录需要可写。下载并核对大小和 SHA-256 后，脚本把音频保存到视频旁边，再发送 ACK。重名文件自动编号，原视频保持不变。此流程不调用 FunASR。

## 提交、下载与确认

下面的命令在同一个终端依次运行。准备一个 `meeting.mp4`，或替换文件名。示例使用配置中的第一个调用方，通过标准输入给 curl 传递令牌。

```sh
BASE=http://127.0.0.1:8080
authcurl() {
  python3 -c 'import json; print("Authorization: Bearer " + json.load(open("clients.json"))[0]["token"])' |
    curl -fsS --header @- "$@"
}

authcurl "$BASE/v1/tasks" \
  -H "Idempotency-Key: meeting-v1-auto" \
  -F file=@meeting.mp4 -F profile=auto -o submit.json

TASK=$(python3 -c 'import json; print(json.load(open("submit.json"))["task_id"])')
authcurl "$BASE/v1/tasks/$TASK"
```

`202` 表示已接单。重复查询，直到状态为 `succeeded` 或 `failed`。两种终态都可以获取事件。

```sh
authcurl "$BASE/v1/tasks/$TASK/result" -o event.json
python3 -m json.tool event.json
```

成功后下载音频。下面的示例将文件存为 `audio.bin`，校验大小和 SHA-256。实际格式见 `result.file_name` 和 `result.mime_type`。

```sh
authcurl "$BASE/v1/tasks/$TASK/audio" -o audio.bin &&
python3 - <<'PY'
import hashlib, json, os
r = json.load(open("event.json"))["result"]
h = hashlib.sha256()
with open("audio.bin", "rb") as f:
    for chunk in iter(lambda: f.read(65536), b""):
        h.update(chunk)
if os.path.getsize("audio.bin") != r["size_bytes"] or h.hexdigest() != r["sha256"]:
    raise SystemExit("校验失败，不要发送 ACK")
print("校验通过", r["file_name"])
PY
```

**确认校验通过且已持久保存文件和事件后，才执行下面的 ACK。** 如果任务失败，只需记录失败事件。ACK 后服务端不再接受新的下载。

```sh
EVENT=$(python3 -c 'import json; print(json.load(open("event.json"))["event_id"])')
authcurl "$BASE/v1/tasks/$TASK/ack" \
  -H 'Content-Type: application/json' -d "{\"event_id\":\"$EVENT\"}"
```

## HTTP 协议

所有 `/v1/*` 接口都需要 `Authorization: Bearer <token>`。令牌对应调用方，跨调用方访问返回 `404`。POST 必须带 `Content-Length`，不接受 chunked 上传。

| 方法与路径 | 约定 |
|---|---|
| `POST /v1/tasks` | 上传 `multipart/form-data`。返回 `202`、`task_id`、`status` 和 `Location` |
| `GET /v1/tasks/{id}` | 查询 `queued → running → succeeded / failed`、尝试次数、回调和消费状态 |
| `GET /v1/tasks/{id}/result` | 获取终态事件，读取不消费。未完成返回 `409` |
| `GET /v1/tasks/{id}/audio` | 流式下载。支持单段 `Range`、`If-Range`、以 SHA-256 为值的 `ETag`。范围无效返回 `416` |
| `POST /v1/tasks/{id}/ack` | 提交事件 ID。重复确认同一事件返回 `200`，ID 不匹配返回 `409` |
| `GET /healthz`、`GET /readyz` | 无需令牌，分别用于存活检查和服务就绪检查。仅对内开放 |
| `GET /capacityz` | 检查全局接单容量。仅用于监控，队列满或空间不足不影响下载与 ACK |

### 提交选项

`file` 和请求头 `Idempotency-Key` 必填。键长 1–128 字节，只允许可见的非空格 ASCII 字符。幂等记录有效期内，同一调用方用同一键、相同文件摘要、输出模式、音轨和回调地址重试会得到原任务。内容不同返回 `409`。若产物已消费或过期，需要用新键重新提取。

| 可选表单字段 | 行为 |
|---|---|
| `audio_track` | 仅对音轨从 0 编号。省略时选第一条标记为默认的音轨，否则选第一条。省略与显式指定 `0` 是不同选项 |
| `profile=auto` | 默认。兼容的 AAC 复制到 M4A，MP3 复制到 MP3。其他受支持音轨转 16 位 FLAC，高位深源音频可能损失精度 |
| `profile=copy` | 只复制可封装的 AAC 或 MP3，不兼容则任务失败 |
| `profile=wav_16k_mono` | 转为 16 kHz 单声道、16 位 PCM WAV |
| `callback_url` | 必须与调用方配置中的完整 HTTPS 地址一致。省略则只支持主动查询 |

`audio_offset_ms` 是有效音频起点相对视频起点的有符号偏移。无法确认时返回 `null`，请勿默认按 0 对齐字幕。

上传超限返回 `413`，参数无效返回 `422`，调用方达到队列上限返回 `429`，服务无容量返回 `503`。接单后的媒体错误出现在 `task.failed` 事件的 `error.code` 中，例如 `NO_AUDIO_TRACK`、`AUDIO_TRACK_NOT_FOUND`、`UNSUPPORTED_COPY`、`DURATION_EXCEEDED` 和 `OUTPUT_TOO_LARGE`。

### 回调和保留期

在 `clients.json` 的调用方对象中增加 `callback_url` 和 `callback_secret`，再重启服务。请使用独立的随机回调密钥。调用方名称与令牌都必须唯一，最多 32 个调用方。名称是任务归属的持久标识，轮换令牌时保留原名，不要把旧名称分配给其他业务。

回调以 POST 发送完整事件。事件包含 idempotency_key，固定回调端点可用它匹配业务请求，即使通知先于提交响应到达。接收方使用原始请求体按以下规则验证签名，对时间戳设置有效窗口，核对消息头和正文中的事件 ID，并按事件 ID 去重。

```text
X-Extractor-Event-Id: <event_id>
X-Extractor-Timestamp: <Unix 秒>
X-Extractor-Signature: v1=<小写十六进制 HMAC-SHA256>

签名数据 = 时间戳 + "." + event_id + "." + 原始 JSON 字节
```

**回调 `2xx` 只确认通知送达。** 仍需下载、保存并显式 ACK。通知投递失败会按指数退避重试，最多投递 10 次，调用方可轮询兜底。确认或到期后，`/result` 和 `/audio` 返回 `410`。精简状态记录清除后返回 `404`。

如需转写，建议 `huahuo-server` 将音频保存为关联源视频的独立音频资产，登记为该资产的 `original`，再通过 FunASR 的 `file` 字段提交转写。提取服务不调用 FunASR，也不需要业务存储凭据。

## 运行参数

下表列出服务进程读取的环境变量。通过 Compose 使用时，在服务的 `environment` 中显式配置所需选项。所有数值应为正整数。

| 变量 | 默认值 | 用途 |
|---|---:|---|
| `CLIENTS_FILE` | 必填 | 容器内调用方 JSON 文件路径。令牌与启用的回调密钥均为 16–256 个非空格可见 ASCII 字符 |
| `DATA_DIR` | 镜像内 `/data` | 已存在的专用持久化目录，容器用户须有读写权限 |
| `PORT` | 8080 | 容器内 HTTP 监听端口 |
| `WORKERS` | 2 | 并行处理的工作进程数，最多 16 |
| `WORKER_JOBS` | 1 | 每个工作进程最多处理的任务数，达到后退出并补充新进程 |
| `TASK_TIMEOUT_SECONDS` | 300 | 单次媒体处理时限 |
| `MAX_INPUT_MIB` | 2048 | 单个上传文件大小上限 |
| `MAX_OUTPUT_MIB` | 1024 | 单个音频文件大小上限 |
| `MAX_AUDIO_SECONDS` | 21600 | 音频时长上限 |
| `MAX_PENDING` | 16 | 全部上传中、排队中和处理中的任务总上限 |
| `MAX_CLIENT_PENDING` | 8 | 单个调用方的上述任务总上限 |
| `RESULT_TTL_SECONDS` | 86400 | 从任务终态起计算的事件与产物保留期，ACK 后提前清理 |
| `HISTORY_SECONDS` | 604800 | 从任务终态起计算的状态及幂等记录保留期，不得小于产物保留期 |
| `CALLBACK_CA_FILE` | 系统信任库 | 可选，HTTPS 回调使用的 CA 证书文件路径 |

## 部署边界

- 只支持单实例独占本地数据卷。SQLite 使用 WAL 和同步提交。服务重启时清理未提交的临时文件，重新排队中断的任务。不要将业务文件放进数据目录，或让多个实例共享网络文件系统上的数据库。
- 主进程负责上传、任务状态、文件发布和回调。独立的工作进程经 Unix 域套接字接收文件描述符，使用自定义 AVIO 处理媒体。运行环境需要支持 Linux seccomp。处理不可信文件时保持 `WORKER_JOBS=1`。
- 输入仅使用 MOV/MP4 和 Matroska/WebM 解封装器。最多 64 个流，所选音轨最多 8 声道、192 kHz。直接复制会核对容器、编码、包数和时长，不会完整解码验证每个压缩包。当前不提供直播、URL 拉取、多轨混音或自动转写。
- HTTP 空闲超时为 60 秒，单次上传或下载限时约 30 分钟。服务自身提供明文 HTTP。跨主机调用时由网关终止 TLS，并配置请求体大小、流式传输、超时和访问控制。回调目标由管理员登记，还应在部署层限制出站网络。
- 提取完成并进入终态后删除上传副本。调用方应保留原始视频直到结果落库，便于过期后重新提取。生产容量需要用实际媒体、磁盘和网络压测，不能直接沿用同步原型的性能数据。

## 容器测试

```sh
docker build --target test -t huahuo-audio-extractor:test .
docker run --rm --network none huahuo-audio-extractor:test
```

构建测试镜像时会运行 go vet 和 Go 单元测试。测试镜像包含 Python、OpenSSL 和 FFmpeg 命令行工具，用于生成样本、校验产物和模拟本地 HTTPS 回调。`tests/integration.py` 检查选轨、复制、转码、错误、幂等、调用方隔离、下载范围、ACK 和重启。`tests/delivery.py` 检查签名、重试、通知成功后继续下载和过期。`tests/recovery.py` 检查故障恢复、超时、进程切换与上传限额。`tests/media_checks.sh` 在独立程序中对媒体模块启用 ASan、UBSan 和泄漏检查。生产镜像不依赖这些测试工具。


## 首版实现边界

- 工作进程提前启动。默认处理一个任务就回收，配置复用时会在切换调用方时更换进程。工作进程地址空间上限 768 MiB。复制和转码共用并发上限，暂无独立转码限流。
- 异常退出的处理任务最多尝试两次，包含重启前已领取的尝试。媒体错误和超时直接失败。服务终止时未完成的任务可在重启后恢复。数据库不可写等致命错误会停止服务，以免确认未持久化的结果。
- 收到 ACK 后立即拒绝新下载，后台清理文件。正在进行的下载或通知可能完成。磁盘余量按最大输入和输出大小保守估计，待领取的音频仍会占用磁盘。
- 回调由一个后台线程顺序投递。仅支持一个固定地址，不允许把任务 ID 动态拼在路径中。域名解析依赖部署环境。若需限制出口 IP，应配置网络策略。
- 尚无监控指标接口、生产负载测试和跨服务联调。首版使用 Debian Bookworm 的系统包，生产发布前需锁定镜像摘要与依赖并完成许可证审查。

## 源码入口

| 文件 | 职责 |
|---|---|
| `service/main.go`、`service/http.go` | 配置、服务生命周期、HTTP 校验及文件传输 |
| `service/store.go`、`service/delivery.go` | SQLite 状态、清理恢复、签名回调和重试 |
| `service/worker.go`、`src/ipc.h`、`src/worker.c` | 工作进程调度、描述符传递、资源限制、超时和原子发布 |
| `src/media.c` | 自定义 AVIO、选轨、复制、转码及校验 |

## 从全 C 版迁移

新旧版本使用同一 SQLite 表结构、任务文件命名和回调协议。升级前停止接单，等待上传结束，备份数据卷和旧镜像。服务关闭后用原配置和原卷启动新镜像。不得同时启动两个实例操作同一卷。运行中的任务恢复时会消耗一次尝试。需要回退时，先停新实例，再用旧镜像、相同配置与数据卷启动。未经确认的音频仍受原到期时间约束。

可选的 `tests/upgrade.py` 需要同时包含新旧二进制及运行依赖的测试环境。设置 `OLD_BIN_DIR`、`NEW_BIN_DIR` 后运行该脚本，可验证升级、恢复和回退。IPC 版本 1 支持 Linux arm64 和 amd64，两个程序需要一起构建、发布。


## 测试 ACK 部署

`deploy/k8s` 提供单副本 Recreate、ClusterIP 与独占数据卷模板。模板默认使用 `linux/arm64`，与测试 Node01 构建平台一致。首次部署前核对测试 context、命名空间、获准使用的常驻节点池及节点架构、ACR 私有仓库拉取授权和专用 PVC。使用常驻节点可避免与 FunASR 的自动停机策略冲突。将镜像占位符替换为已发布的 ACR VPC 镜像摘要。首次准备存储时应确认获准的块存储类、容量和云盘费用。

首次部署前确认专用 Secret `huahuo-audio-extractor-clients` 已配置 `clients.json` 键。不要复用本地令牌、主服务的云密钥或 FunASR 的令牌。仅发布集群内部端口 8080。容量告警使用 `/capacityz`，K8s 使用 `/readyz` 作为就绪探针，以便容量不足时继续领取产物。

上线前使用服务端 dry-run 检查资源。上线后验证任务提交、结果、下载校验和 ACK。回滚应用时保留 PVC 和 Secret，不要删除整套资源。
