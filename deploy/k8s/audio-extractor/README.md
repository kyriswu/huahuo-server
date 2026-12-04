# 测试 ACK 音频提取服务发布

音频提取和 API、Worker、Scheduler、Admin 共用 [Node01 发布入口](../verify-from-ecs.sh)、[镜像构建脚本](../build-and-push.sh) 和 [Deployment 验证与更新脚本](../verify-candidate.py)。受保护 `main` 提供部署代码。音频提取从 `test` 提交的 `services/audio-extractor` 构建 `linux/arm64` 镜像，使用独立的 `audio-extractor-<sha>` 标签。

## 首次准备

由已有权限的测试集群维护者在 `ns-applications` 完成首次准备。

1. 核对测试 ACK 上下文和现有常驻节点池。Node01 的 `HUAHUO_TEST_BUILD_PLATFORM` 应为 `linux/arm64`。滚动更新需要额外调度一个 Pod，每个 Pod 请求 6 GiB 节点临时存储。
2. 核对 Secret `huahuo-audio-extractor-clients` 的 `clients.json` 可由容器读取。使用独立测试令牌和合成视频验收。
3. 首次安装使用受保护 `main` 的 [工作负载清单](../manifests/audio-extractor.yaml)。填入已核对的常驻节点池 ID，对具名 Deployment 和 ClusterIP Service 做服务端 dry-run，再创建缺失对象。Deployment 初始副本为 0。用 [具名 RBAC](rbac.yaml) 授予现有测试发布 ServiceAccount 所需权限。滚动验收沿用 Server 发布身份已有的 Pod 和 ReplicaSet 查询权限。

## 日常发布与回滚

发布器在构建前检查授权、Deployment、Service、临时 `emptyDir` 和 Secret 挂载。ACR 确认摘要后，共用验证器对更新执行服务端 dry-run，写入前再确认 `test` 分支头和剩余发布时间。更新时核对 Deployment UID 和 generation。首次启动将副本数从 0 调到 1，之后发布只换镜像并等待新 Pod 就绪和旧 Pod 退出。首次部署后经内部 ClusterIP 调用 `POST /v1/extractions`，核对返回的音频和摘要。

每个请求独立，输入和输出仅在当前 Pod 的临时目录中处理。请求中断时调用方用原视频重试。回退时由维护者将该 Deployment 镜像改回上一个兼容的无状态版本摘要，复核就绪与提取结果。最近成功摘要保存在 `$HUAHUO_TEST_ACK_STATE_DIR/audio-extractor/last-release.json`。Node01 共用私有发布日志按 SHA 记录在 `$HUAHUO_TEST_ACK_STATE_DIR`。

本地隔离检查使用 `python3 -B deploy/k8s/test_verify_candidate.py` 和 `python3 -B deploy/k8s/test_verify_from_ecs.py`。
