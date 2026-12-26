# Manticore 独立组件

本目录仅负责 Manticore 引擎本身的发布。[文件资产索引](https://github.com/kyriswu/huahuo-server/blob/test/docs/runbooks/manticore-file-assets.md)由 API、Worker 通过独立配置接入。引擎发布不会自动建业务表、启用索引或回填数据。两套环境模板独立管理，测试发布继续使用已审的 test 版本。

- [base](base/) 共享 ServiceAccount、Service、StatefulSet 容器规范与认证脚本。
- [environments/test](environments/test/) 对应 `test` 分支，使用现有 Node01 和静态本地卷。
- [environments/production](environments/production/) 对应未来从 `main` 发布的独立生产 ACK，预留独立资源规格、节点池、持久卷及多节点通信。
- `render.py` 使用 `kubectl kustomize`（或独立 Kustomize）在本地渲染指定环境，检查该环境的镜像 digest，并生成配置校验和。两个环境各自管理 `image.lock` 和 `manticore.conf`。
- `release-test.py`、`release-from-node01.sh` 和 `verify.sh` 是现有测试部署入口，核对测试 ACK 与 Node01。生产模板当前仅供配置和渲染，正式生产发布入口待生产环境接入时单独建设。

## 测试环境

测试 ACK 使用北京 Node01（ECS `i-2zeaydxol26pp3dxg1ak`、节点 `cn-beijing.172.16.71.173`）。

| 配置 | 测试值 |
| --- | --- |
| StatefulSet / Pod | `ns-applications/huahuo-manticore` / `huahuo-manticore-0` |
| CPU / 内存 requests | 100m / 384Mi |
| CPU / 内存 limits | 500m / 1Gi |
| 引擎 | 官方 ARM64 镜像，`environments/test/image.lock` 记录版本与不可变 digest |
| 服务地址 | `http://huahuo-manticore.ns-applications.svc.cluster.local:9308` |
| 管理 SQL | Pod 内部 127.0.0.1:9306 |
| 数据目录 | Node01 `/var/lib/container/huahuo-manticore/test` |
| PVC / PV | `huahuo-manticore-data` / `huahuo-manticore-test-data`（Retain，5Gi 声明容量） |

容器内的官方入口启动 searchd，并根据持久化的认证状态使用同一个管理员 Secret。Service 只暴露集群内 HTTP，NetworkPolicy 允许同命名空间的 Server API、Worker、对应发布验证 Job 和显式带 `huahuo.io/manticore-client=true` 的探测 Pod。管理员用于维护，API 与 Worker 各用独立的业务表级读写令牌。管理员密码由首次发布生成并存于 `huahuo-manticore-admin` Secret，后续发布保持原值。

## 独立发布与更新

使用已获准管理测试 ACK、写入已有 ACR 仓库、调用 Node01 云助手的运维身份。独立发布入口由运维单独触发，与 Server 的自动发布时序独立。

从本地已检出的受审 test 代码执行以下命令。复用现有 Aliyun CLI 身份，也可指定已有 `--profile`。本地需 Python 3 和 OpenSSL。启动器核对账号，获取短期 ACK 与 ACR 凭据，使用 Node01 独立生成的一次性密钥加密传输，在 Node01 执行该提交中的独立发布入口，读取真实验收回执。短期明文仅存于 Node01 私有的 `/run` 目录，命令结束时清理。用户的长期 AccessKey 只由原有 CLI 身份使用。

```bash
python3 deploy/k8s/manticore/release-test.py "$(git rev-parse HEAD)"
```

升级时通过 `--backup-dir /path/to/protected-backup` 指定 Node01 已准备好的保护目录。

也可以直接通过 Node01 维护终端执行。宿主复用现有 Docker/Buildx、ACR 内网镜像写入凭据、读取 huahuo-server 的 Git 身份、Python 3、kubectl 和已验证的测试集群上下文。脚本固定集群 API 地址和节点实例 ID，签入的测试分支 SHA 为独立组件的发布版本。

在专用 Git checkout 中检出当前已审 `origin/test` 提交，使用该提交工作树中的脚本：

```bash
export HUAHUO_TEST_ACK_CONTEXT=<现有测试运维上下文>
bash deploy/k8s/manticore/release-from-node01.sh "$(git rev-parse HEAD)"
```

首次发布确认 Node01 Ready、磁盘挂载及可用空间；通过 Node01 已有的 Docker 镜像代理同步官方 ARM64 镜像到现有内网 ACR 的独立 Manticore 标签并复核 digest；服务端 dry-run 后创建本地存储、Secret、ServiceAccount、Service、NetworkPolicy、ConfigMap 与 StatefulSet。镜像在节点使用 ACR digest。启动、身份检查及 Pod/PVC/Service 验证均通过才写成功记录 `/var/lib/huahuo-manticore-test-release/last-release.json`。重复执行同一版本保留原 Secret、原 PV 及正在运行的工作负载。

引擎版本升级修改 `environments/test/image.lock`，配置修改 `environments/test/manticore.conf`。同样经过 test PR 检查并在 Node01 执行独立发布。镜像或配置发生变化时，先停止唯一 Pod，再将静止的数据目录完整归档，包括认证状态以及 binlog，验证归档后启动新版本。维护前指定运维已准备好的受保护备份目录，建议使用独立于 Node01 磁盘的备份去向：

```bash
export HUAHUO_MANTICORE_BACKUP_DIR=<已有受保护备份目录>
bash deploy/k8s/manticore/release-from-node01.sh "$(git rev-parse HEAD)"
```

单副本在升级期间有短暂中断。若升级或归档失败，原目录和旧成功回执仍保留。查看 StatefulSet 与 Pod 现场状态，确认旧镜像是否已打开过新格式，再决定重试或从升级前完整归档恢复到新的数据目录。备份包含认证材料，需要限制读取与保留。删除 PVC 或回滚镜像不会自动恢复旧磁盘格式。

5Gi 是本地 PV 的声明容量，多个目录共享 Node01 的实际 ext4 文件系统。文件系统扩容后路径可继续使用；新增独立磁盘时应安排维护窗口，确保数据迁移和路径挂载正确。日常监控 Node01 文件系统剩余空间，以及 Pod CPU、内存、CPU throttling、重启与 OOM。后续分词和表结构按业务单独提交并管理，不放在引擎启动步骤里。

## 测试验收

```bash
image=$(jq -r .image /var/lib/huahuo-manticore-test-release/last-release.json)
bash deploy/k8s/manticore/verify.sh "$image" --verify-persistence
```

常规发布会核对 Node01 节点、精确资源配置、PVC Bound、服务端点、管理员 SQL 成功和匿名 SQL 拒绝，并通过独立的临时 Pod 检查集群 DNS 及匿名 HTTP 401。首发自动额外执行上述持久化验收：新建随机名称的临时测试表，插入测试文档，进行关键词检索，滚动替换 Pod 后复查原记录与权限，成功后只删除本次临时表。若测试中断，临时表留作诊断，先确认具体名称再清理。

实时表在业务设计时限制各表 `rt_mem_limit`，可先从 32–64 MiB 起步。该值只限制单张表的 RAM chunk；整个容器由 1Gi 的内存限制约束。

Manticore 独立部署目录内已列入检查范围的变更使用仓库现有 release 检查，运行独立脚本及两个环境的渲染测试。如果包含业务改动或新增未列入的部署文件，再走完整 Server CI。两套清单可以在装有 Python 3、kubectl（或独立 Kustomize）和 Ruby 的环境离线验证。

```bash
python3 -B deploy/k8s/test_manticore_release.py
```

### 首次现场结果（2026-12-18）

- Node01 数据盘已挂载至 `/var/lib/container`，194 GiB 总容量、约 95 GiB 可用。
- 官方 32.1.3 的 ARM64 digest 已同步至 ACR，运行的 Pod Ready 为 1/1。PVC Bound，HTTP ClusterIP 192.168.31.40:9308。
- 独立验收云助手执行 `t-bj076frqtvjr20w` 成功，临时客户端经集群 DNS 获得匿名 HTTP 401，测试表在 Pod 重建后仍返回原记录，随后删除临时表。
- 成功发布回执记录 test SHA `8b6f8f749c55e3ddb96ad971e9b0bfd522f75d91`。重建后观测到 9m CPU、36Mi 内存（空闲快照；实际业务负载尚未接入）。
- 官方镜像的 MySQL 客户端配置默认启用表格输出；现场以无默认配置的批量 SQL 客户端完成验收，发布脚本同步修复此行为。

## 生产环境配置与扩容

生产模板采用独立 ACK 和集群内凭据，示例规格在实际生产部署前根据负载、节点和磁盘确定。该模板可以离线渲染，当前没有生产部署任务、生产云凭据或自动扩容控制器。

| 配置 | 位置与示例值 |
| --- | --- |
| 副本数 | `production/kustomization.yaml` 的 `replicas.count`，初始 1 |
| CPU / 内存 | `production/statefulset.patch.yaml`，示例 requests 500m / 1Gi，limits 1 / 2Gi |
| 节点池 | `huahuo.io/manticore-pool=production`，示例 ARM64 |
| 存储 | `volumeClaimTemplates`，独立 StorageClass `huahuo-manticore-production`，示例每 Pod 20Gi |
| 镜像与引擎 | `production/image.lock`、`production/manticore.conf` |
| 拉取与管理员凭据 | 生产集群的 `huahuo-manticore-registry`、`huahuo-manticore-admin` Secret |

这里的路径均相对于 `environments/`。离线预览使用对应环境的上游 digest，实际部署时使用生产仓库中相同 digest 的镜像。

```bash
python3 deploy/k8s/manticore/render.py production \
  --image "$(cat deploy/k8s/manticore/environments/production/image.lock)" \
  > /tmp/manticore-production.yaml
```

### 节点和磁盘

生产环境准备带有 `huahuo.io/manticore-pool=production` 标签及同名 `NoSchedule` taint 的专用节点池。必须提供足够的节点，Pod 反亲和性要求每台主机最多运行一个 Manticore Pod。若采用会自动扩展的节点池，按实际 ACK 配置协调节点数量和副本数。

StorageClass 由生产集群提供，使用 `Retain` 回收策略和 `WaitForFirstConsumer` 绑定。可以选择 ECS 独立数据盘或节点本地 PV。使用本地 PV 时，每台主机准备独立挂载目录及带该主机 nodeAffinity 的 PV，容量满足 claim 请求。Kubernetes 为各序号创建 `data-huahuo-manticore-0`、`data-huahuo-manticore-1` 等 PVC。缩容或删除 StatefulSet 时保留 PVC。若后期增加单卷容量，按所选 StorageClass 的扩容机制处理现有 PVC。

### 多节点数据与访问

扩容时调整生产 `replicas.count`，为每个副本准备一个符合条件的节点及独立磁盘。生产引擎通过 Downward API 获取 Pod IPv4 地址与序号，配置专用 peer 端口 9312、复制端口 9360–9370 和稳定的 `server_id`（1–127）。每个 Pod 的 DNS 为 `huahuo-manticore-<序号>.huahuo-manticore-headless.ns-applications.svc.cluster.local`。NetworkPolicy 允许 Manticore Pod 之间的 peer 通信，以及 CoreDNS 的 53 端口。正式接入时核对 CNI 对端口范围的支持及实际 DNS 标签。

新增 Pod 初始有独立的数据目录。业务 ClusterIP 和客户端 NetworkPolicy 暂时只指向 `huahuo-manticore-0`，确保扩容中的空节点不会接收业务查询。生产正式启用多节点数据时，使用 Manticore [复制集群](https://manual.manticoresearch.com/Creating_a_cluster/Setting_up_replication/Setting_up_replication) 或 [分片表](https://manual.manticoresearch.com/Creating_a_table/Creating_a_sharded_table/Creating_a_sharded_table)，安排集群建组、表归属和数据同步。如果开启复制，同步受控的复制用户及其存储认证数据，检查加入状态、数据一致性和节点替换后重新加入的行为。相同密码独立初始化出的认证记录可能不同。开放多个节点的业务流量前，需要将集群与数据同步状态纳入就绪探针，并按拓扑调整对外 Service 和客户端 NetworkPolicy。生产模板不会自动创建集群或业务表。

生产 StatefulSet 使用 `OnDelete` 更新策略，ConfigMap 名称含内容哈希，运维可按节点安排版本升级、备份并核对集群状态。旧 ConfigMap 需保留至旧版本 Pod 全部替换完成。正式生产入口应从已审的 `main` 版本渲染生产清单，并校验生产 ACK 的独立上下文和凭据。生产规格、StorageClass、网络、备份和实际多节点一致性需要在生产接入时验证。

### 外部世界三张实时表

应用进程不执行建表。部署前用已授权的维护身份确认目标集群、Pod 和数据备份，在仓库根目录执行以下操作。建表脚本只对缺失的表生效。校验脚本逐表检查字段、原文仅存储、词流仅索引、分词配置和内存预算，遇到同名异构的表会失败。遇到差异先停止启用采集并核查实际表，保留现有数据。

```bash
set -euo pipefail
world_sql() {
  kubectl --context="${HUAHUO_MANTICORE_CONTEXT:?}" --namespace="${HUAHUO_MANTICORE_NAMESPACE:?}" \
    exec -i huahuo-manticore-0 -c manticore -- bash /etc/huahuo-manticore/admin-sql.sh "$@"
}
world_sql < infra/manticore/external-world-v1.sql
world_sql -e 'SHOW CREATE TABLE world_articles_v1; SHOW CREATE TABLE world_source_blocks_v1; SHOW CREATE TABLE world_search_chunks_v1;' \
  | python3 -B deploy/k8s/manticore/verify-world-schema.py
```

请对照实际 API 和 Worker 使用的独立账户授予表级权限。以下 `asset_api` 和 `asset_worker` 是隔离测试中的账户名。API 只能读这三张表，写入只由 Worker 执行。在线角色没有建表或改表权限。维护凭据留在容器内，业务请求继续使用对应角色的 `MANTICORE_URL` 和 `MANTICORE_TOKEN`。

```sql
GRANT read ON 'world_articles_v1' TO 'asset_api';
GRANT read ON 'world_source_blocks_v1' TO 'asset_api';
GRANT read ON 'world_search_chunks_v1' TO 'asset_api';
GRANT read ON 'world_articles_v1' TO 'asset_worker';
GRANT read ON 'world_source_blocks_v1' TO 'asset_worker';
GRANT read ON 'world_search_chunks_v1' TO 'asset_worker';
GRANT write ON 'world_articles_v1' TO 'asset_worker';
GRANT write ON 'world_source_blocks_v1' TO 'asset_worker';
GRANT write ON 'world_search_chunks_v1' TO 'asset_worker';
```

原文段是唯一在线原文。Worker 的写权限覆盖整张表，采集任务只允许对原文段发起 INSERT。检索片清理限于同一篇作品已退役的构建，适配器不提供删除原文段的方法。上线前将原文段、目录、撤销记录和 PG 账本一起纳入异机备份与恢复演练。

### 首次现场结果（2026-12-18）

- Node01 数据盘已挂载至 `/var/lib/container`，194 GiB 总容量、约 95 GiB 可用。
- 官方 32.1.3 的 ARM64 digest 已同步至 ACR，运行的 Pod Ready 为 1/1。PVC Bound，HTTP ClusterIP 192.168.31.40:9308。
- 独立验收云助手执行 `t-bj076frqtvjr20w` 成功，临时客户端经集群 DNS 获得匿名 HTTP 401，测试表在 Pod 重建后仍返回原记录，随后删除临时表。
- 成功发布回执记录 test SHA `8b6f8f749c55e3ddb96ad971e9b0bfd522f75d91`。重建后观测到 9m CPU、36Mi 内存（空闲快照；实际业务负载尚未接入）。
- 官方镜像的 MySQL 客户端配置默认启用表格输出；现场以无默认配置的批量 SQL 客户端完成验收，发布脚本同步修复此行为。

## 生产环境配置与扩容

生产模板采用独立 ACK 和集群内凭据，示例规格在实际生产部署前根据负载、节点和磁盘确定。该模板可以离线渲染，当前没有生产部署任务、生产云凭据或自动扩容控制器。

| 配置 | 位置与示例值 |
| --- | --- |
| 副本数 | `production/kustomization.yaml` 的 `replicas.count`，初始 1 |
| CPU / 内存 | `production/statefulset.patch.yaml`，示例 requests 500m / 1Gi，limits 1 / 2Gi |
| 节点池 | `huahuo.io/manticore-pool=production`，示例 ARM64 |
| 存储 | `volumeClaimTemplates`，独立 StorageClass `huahuo-manticore-production`，示例每 Pod 20Gi |
| 镜像与引擎 | `production/image.lock`、`production/manticore.conf` |
| 拉取与管理员凭据 | 生产集群的 `huahuo-manticore-registry`、`huahuo-manticore-admin` Secret |

这里的路径均相对于 `environments/`。离线预览使用对应环境的上游 digest，实际部署时使用生产仓库中相同 digest 的镜像。

```bash
python3 deploy/k8s/manticore/render.py production \
  --image "$(cat deploy/k8s/manticore/environments/production/image.lock)" \
  > /tmp/manticore-production.yaml
```

### 节点和磁盘

生产环境准备带有 `huahuo.io/manticore-pool=production` 标签及同名 `NoSchedule` taint 的专用节点池。必须提供足够的节点，Pod 反亲和性要求每台主机最多运行一个 Manticore Pod。若采用会自动扩展的节点池，按实际 ACK 配置协调节点数量和副本数。

StorageClass 由生产集群提供，使用 `Retain` 回收策略和 `WaitForFirstConsumer` 绑定。可以选择 ECS 独立数据盘或节点本地 PV。使用本地 PV 时，每台主机准备独立挂载目录及带该主机 nodeAffinity 的 PV，容量满足 claim 请求。Kubernetes 为各序号创建 `data-huahuo-manticore-0`、`data-huahuo-manticore-1` 等 PVC。缩容或删除 StatefulSet 时保留 PVC。若后期增加单卷容量，按所选 StorageClass 的扩容机制处理现有 PVC。

### 多节点数据与访问

扩容时调整生产 `replicas.count`，为每个副本准备一个符合条件的节点及独立磁盘。生产引擎通过 Downward API 获取 Pod IPv4 地址与序号，配置专用 peer 端口 9312、复制端口 9360–9370 和稳定的 `server_id`（1–127）。每个 Pod 的 DNS 为 `huahuo-manticore-<序号>.huahuo-manticore-headless.ns-applications.svc.cluster.local`。NetworkPolicy 允许 Manticore Pod 之间的 peer 通信，以及 CoreDNS 的 53 端口。正式接入时核对 CNI 对端口范围的支持及实际 DNS 标签。

新增 Pod 初始有独立的数据目录。业务 ClusterIP 和客户端 NetworkPolicy 暂时只指向 `huahuo-manticore-0`，确保扩容中的空节点不会接收业务查询。生产正式启用多节点数据时，使用 Manticore [复制集群](https://manual.manticoresearch.com/Creating_a_cluster/Setting_up_replication/Setting_up_replication) 或 [分片表](https://manual.manticoresearch.com/Creating_a_table/Creating_a_sharded_table/Creating_a_sharded_table)，安排集群建组、表归属和数据同步。如果开启复制，同步受控的复制用户及其存储认证数据，检查加入状态、数据一致性和节点替换后重新加入的行为。相同密码独立初始化出的认证记录可能不同。开放多个节点的业务流量前，需要将集群与数据同步状态纳入就绪探针，并按拓扑调整对外 Service 和客户端 NetworkPolicy。生产模板不会自动创建集群或业务表。

生产 StatefulSet 使用 `OnDelete` 更新策略，ConfigMap 名称含内容哈希，运维可按节点安排版本升级、备份并核对集群状态。旧 ConfigMap 需保留至旧版本 Pod 全部替换完成。正式生产入口应从已审的 `main` 版本渲染生产清单，并校验生产 ACK 的独立上下文和凭据。生产规格、StorageClass、网络、备份和实际多节点一致性需要在生产接入时验证。
