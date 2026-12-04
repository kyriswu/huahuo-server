# 测试 ACK 音频提取服务发布

沿用测试环境的 Node01、ACK 上下文和 ACR VPC 仓库。受保护 `main` 提供部署代码，Node01 从通过 CI 的 `test` 提交归档 `services/audio-extractor`，构建 `linux/arm64` 生产镜像，推送独立的 `audio-extractor-<sha>` 标签，并核对镜像摘要。

## 首次准备

由已有权限的测试集群维护者在 `ns-applications` 完成首次准备。

1. 核对测试 ACK 上下文和现有常驻节点池。Node01 的 `HUAHUO_TEST_BUILD_PLATFORM` 应为 `linux/arm64`，所选池应有可调度的 Linux arm64 节点，磁盘可用区和容量也要满足要求。
2. 核对独占的现有 `huahuo-audio-extractor-data` PVC 已为 `Bound`，卷为可写文件系统，并可由 UID/GID 10001 读写。卷须为 `ReadWriteOnce` 或 `ReadWriteOncePod`，并由此服务独占。使用 `WaitForFirstConsumer` 的新 PVC 会在调度消费者前保持 `Pending`。该入口会在启动工作负载前拒绝未绑定的 PVC，因此首发应提前准备已绑定的卷。
3. 核对现有 Secret `huahuo-audio-extractor-clients`，其中 `clients.json` 使用独立测试调用方配置，并确保容器可读取挂载文件。日常发布账号没有读写 Secret 的权限。首次验收可使用专用调用方令牌和非用户测试视频。
4. 首次安装使用受保护 `main` 的 `bootstrap.yaml`。将常驻池替换为已核对的节点池 ID，对具名 Deployment 和 ClusterIP Service 做服务端 dry-run，再创建缺失对象。Deployment 初始副本为 0。已存在的工作负载请比对清单和角色要求并保留现有镜像与副本。用 `rbac.yaml` 将所需的具名资源权限授予现有测试发布 ServiceAccount。

## 日常发布与回滚

发布器首先检查该 SHA 仍是 `test` 分支头，检查 Deployment、Service、PVC 和具名授权。构建并向 ACR 验证摘要后，它再次检查分支及依赖资源，对仅含 Deployment 镜像和副本数的变更执行服务端 dry-run。写入前确认 Node01 的固定命令在 85 分钟总预算内还剩至少 13 分钟。写入时用读取到的 Kubernetes 资源版本防止覆盖并发编辑。随后等待该 Deployment 的新版本已被控制器观察、镜像摘要匹配且唯一副本 Ready/Available。发布器使用 `/readyz` 探针确认容器可用。部署后用内部 ClusterIP 完成一次提交、下载校验和 ACK 验收。

音频提取采用单副本 Recreate。更新期间会有中断，任务及结果保存在专用卷。回退时由维护者将该 Deployment 镜像改回上一已知成功的摘要，保留 PVC 和 Secret，并复核就绪与结果。最近成功摘要保存在音频提取目录的 `last-release.json`。Node01 私有日志可在 `$HUAHUO_TEST_ACK_STATE_DIR/audio-extractor` 下按 SHA 定位。首次准备和排障由实际对象状态及日志判断。

本地隔离检查使用 `python3 -B deploy/k8s/audio-extractor/test_release.py`。
