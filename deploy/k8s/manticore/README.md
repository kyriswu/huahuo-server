# Manticore 测试环境独立组件

本目录负责 Manticore 引擎本身的发布。业务 API、Admin、Worker、Scheduler、H5 均没有接入，服务端发布清单不需要更新，也不执行 PostgreSQL 迁移。测试 ACK 使用北京 Node01（ECS `i-2zeaydxol26pp3dxg1ak`、节点 `cn-beijing.172.16.71.173`）。生产实例和存储另行配置。

| 配置 | 测试值 |
| --- | --- |
| StatefulSet / Pod | `ns-applications/huahuo-manticore` / `huahuo-manticore-0` |
| CPU / 内存 requests | 100m / 384Mi |
| CPU / 内存 limits | 500m / 1Gi |
| 引擎 | 官方 ARM64 镜像，`image.lock` 记录版本与不可变 digest |
| 服务地址 | `http://huahuo-manticore.ns-applications.svc.cluster.local:9308` |
| 管理 SQL | Pod 内部 127.0.0.1:9306 |
| 数据目录 | Node01 `/var/lib/container/huahuo-manticore/test` |
| PVC / PV | `huahuo-manticore-data` / `huahuo-manticore-test-data`（Retain，5Gi 声明容量） |

容器内的官方入口启动 searchd，并根据持久化的认证状态使用同一个管理员 Secret。Service 只暴露集群内 HTTP，NetworkPolicy 只允许同命名空间显式带 `huahuo.io/manticore-client=true` 的 Pod；首期没有业务 Pod 使用这个标签。管理员只用于维护和验收。后续业务接入时单独分配最小权限的身份，并启用适当的传输保护。管理员密码由首次发布生成并存于 `huahuo-manticore-admin` Secret，后续发布保持原值。

## 独立发布与更新

使用已获准管理测试 ACK、写入已有 ACR 仓库、调用 Node01 云助手的运维身份。独立发布入口由运维单独触发，与 Server 的自动发布时序独立。

从本地已检出的受审 test 代码执行以下命令。复用现有 Aliyun CLI 身份，也可指定已有 `--profile`。本地需 Python 3 和 OpenSSL。启动器核对账号，获取短期 ACK 与 ACR 凭据，使用 Node01 独立生成的一次性密钥加密传输，在 Node01 执行该提交中的独立发布入口，读取真实验收回执。短期明文仅存于 Node01 私有的 `/run` 目录，命令结束时清理。用户的长期 AccessKey 只由原有 CLI 身份使用。

```bash
python3 deploy/k8s/manticore/release-test.py "$(git rev-parse HEAD)"
```

升级时通过 `--backup-dir /path/to/protected-backup` 指定 Node01 已准备好的保护目录。

也可以直接通过 Node01 维护终端执行。宿主复用现有 Docker/Buildx、ACR 内网镜像写入凭据、读取 huahuo-server 的 Git 身份、kubectl 和已验证的测试集群上下文。脚本固定集群 API 地址和节点实例 ID，签入的测试分支 SHA 为独立组件的发布版本。

在专用 Git checkout 中检出当前已审 `origin/test` 提交，使用该提交工作树中的脚本：

```bash
export HUAHUO_TEST_ACK_CONTEXT=<现有测试运维上下文>
bash deploy/k8s/manticore/release-from-node01.sh "$(git rev-parse HEAD)"
```

首次发布确认 Node01 Ready、磁盘挂载及可用空间；通过 Node01 已有的 Docker 镜像代理同步官方 ARM64 镜像到现有内网 ACR 的独立 Manticore 标签并复核 digest；服务端 dry-run 后创建本地存储、Secret、ServiceAccount、Service、NetworkPolicy、ConfigMap 与 StatefulSet。镜像在节点使用 ACR digest。启动、身份检查及 Pod/PVC/Service 验证均通过才写成功记录 `/var/lib/huahuo-manticore-test-release/last-release.json`。重复执行同一版本保留原 Secret、原 PV 及正在运行的工作负载。

引擎版本升级修改 `image.lock`，配置修改 `manticore.conf`。同样经过 test PR 检查并在 Node01 执行独立发布。镜像或配置发生变化时，先停止唯一 Pod，再将静止的数据目录完整归档，包括认证状态以及 binlog，验证归档后启动新版本。维护前指定运维已准备好的受保护备份目录，建议使用独立于 Node01 磁盘的备份去向：

```bash
export HUAHUO_MANTICORE_BACKUP_DIR=<已有受保护备份目录>
bash deploy/k8s/manticore/release-from-node01.sh "$(git rev-parse HEAD)"
```

单副本在升级期间有短暂中断。若升级或归档失败，原目录和旧成功回执仍保留。查看 StatefulSet 与 Pod 现场状态，确认旧镜像是否已打开过新格式，再决定重试或从升级前完整归档恢复到新的数据目录。备份包含认证材料，需要限制读取与保留。删除 PVC 或回滚镜像不会自动恢复旧磁盘格式。

5Gi 是本地 PV 的声明容量，多个目录共享 Node01 的实际 ext4 文件系统。文件系统扩容后路径可继续使用；新增独立磁盘时应安排维护窗口，确保数据迁移和路径挂载正确。日常监控 Node01 文件系统剩余空间，以及 Pod CPU、内存、CPU throttling、重启与 OOM。后续分词和表结构按业务单独提交并管理，不放在引擎启动步骤里。

## 验收

```bash
image=$(jq -r .image /var/lib/huahuo-manticore-test-release/last-release.json)
bash deploy/k8s/manticore/verify.sh "$image" --verify-persistence
```

常规发布会核对 Node01 节点、精确资源配置、PVC Bound、服务端点、管理员 SQL 成功和匿名 SQL 拒绝，并通过独立的临时 Pod 检查集群 DNS 及匿名 HTTP 401。首发自动额外执行上述持久化验收：新建随机名称的临时测试表，插入测试文档，进行关键词检索，滚动替换 Pod 后复查原记录与权限，成功后只删除本次临时表。若测试中断，临时表留作诊断，先确认具体名称再清理。

实时表在业务设计时限制各表 `rt_mem_limit`，可先从 32–64 MiB 起步。该值只限制单张表的 RAM chunk；整个容器由 1Gi 的内存限制约束。

Manticore 独立部署目录内已列入检查范围的变更使用仓库现有 release 检查，运行独立脚本验收测试。如果包含业务改动或新增未列入的部署文件，再走完整 Server CI。

### 首次现场结果（2026-12-18）

- Node01 数据盘已挂载至 `/var/lib/container`，194 GiB 总容量、约 95 GiB 可用。
- 官方 32.1.3 的 ARM64 digest 已同步至 ACR，运行的 Pod Ready 为 1/1。PVC Bound，HTTP ClusterIP 192.168.31.40:9308。
- 独立验收云助手执行 `t-bj076frqtvjr20w` 成功，临时客户端经集群 DNS 获得匿名 HTTP 401，测试表在 Pod 重建后仍返回原记录，随后删除临时表。
- 成功发布回执记录 test SHA `8b6f8f749c55e3ddb96ad971e9b0bfd522f75d91`。重建后观测到 9m CPU、36Mi 内存（空闲快照；实际业务负载尚未接入）。
- 官方镜像的 MySQL 客户端配置默认启用表格输出；现场以无默认配置的批量 SQL 客户端完成验收，发布脚本同步修复此行为。
