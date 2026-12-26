# Kubernetes 节点出网代理

集群内应用使用 `http://egress-proxy.net-ops:3128` 访问公网 HTTPS 443，供应商域名不用逐个登记。基础清单在 Linux 工作节点运行代理，由同节点的代理建立 HTTPS 隧道。测试和生产 overlay 只在标记 `egress-proxy=enabled` 且已验证能出网的节点运行代理，由同一个 Service 分流到已就绪的代理副本。

使用开源 3proxy 的发布方镜像，固定多架构摘要。它校验来源网段、CONNECT 方法、目标端口和实际连接的 IPv4 地址。默认开放公网 HTTPS 443。各环境可在 `connect-exceptions.txt` 中按行登记精确 DNS 域名和额外端口，仍须通过来源和目的 IP 检查。Test overlay 中已有 Zilliz gRPC 19530 的规则，基础清单与 production overlay 默认无额外规则。每个副本初始调度量为 50m CPU、64 MiB 内存。独立出网配置不会触发 Server 应用部署。

## 接入一个集群

1. 选定 kubeconfig context。确认 Kubernetes 1.26+、IPv4 主节点地址为私网 InternalIP、业务所在节点能连接公网、端口 3128 空闲，且运维命名空间允许 `hostNetwork`。虚拟节点不适用；带自定义污点的节点按需在集群 overlay 添对应容忍。使用基础清单的本地路由时，业务节点需要自己的就绪代理。测试和生产 overlay 均使用跨节点路由。
2. 在对应 overlay 的 `clients.txt` 填代理实际看到的业务 Pod 来源网段。Test overlay 已记录测试 ACK 的 Terway Pod 网段，新集群在确认来源前保留默认拒绝的占位值。测试 overlay 使用现有 ACR 私网仓库里的同摘要镜像。Test ACK 的托管 ACR 免密组件需在现有配置中追加 `net-ops` 和 `sa-egress-proxy`。正式环境如需使用私网镜像仓库，根据其环境在对应 overlay 填写已同步的镜像地址和摘要。
3. 先确认节点的 3128 只对内网授权范围开放。代理按实际连接的 IPv4 地址拦截私网和保留地址，其中包括阿里云元数据地址。若集群在内部使用公网分配的 IP 网段，部署前把这些网段也加入 `proxy.cfg` 的拒绝规则。不要用单独的 Kubernetes NetworkPolicy 代替对 `hostNetwork` 入口的验证。

给已验证能访问公网的测试节点加上 `egress-proxy=enabled` 标签。准备完成后，在此目录运行：

```sh
python3 tests/validate-policy.py
kubectl --context "$ACK_CONTEXT" apply -f base/namespace.yaml
kubectl --context "$ACK_CONTEXT" apply --dry-run=server -k overlays/test
kubectl --context "$ACK_CONTEXT" apply -k overlays/test
kubectl --context "$ACK_CONTEXT" -n net-ops rollout status daemonset/egress-proxy --timeout=3m
```

用 EndpointSlice 的节点和就绪信息对照业务 Pod 所在节点。首次接入可保留默认拒绝配置，从业务 Pod 发起 `CONNECT 192.0.2.1:443`，预期返回 403。在同节点代理日志里将 `source` 和调用 Pod 的 IP 对照。多个来源被转换成同一个节点 IP 时，先核对网络路径和授权边界。

测试 overlay 从代理容器内发起一次普通 HTTP 请求，收到预期的 403 后将副本标为就绪。节点 TCP 探针此前超时，导致 Service 丢失全部端点，而代理仍能建立经过验证的 HTTPS 隧道。容器内探针同时确认监听端口和 CONNECT 限制生效。

代理入口使用镜像现有的 BusyBox shell 作为容器 PID 1，回收探针遗留的孤儿进程，并向 3proxy 转发终止信号、等待其退出。BusyBox `timeout` 会创建监视子进程，之前的 3proxy PID 1 没有回收它们，测试 Node01 曾积累 7,470 个僵尸进程。独立回归入口为 `python3 tests/test-proxy.py probe-reaping`，同时验证重复探针与正常停机。

确认并应用来源网段后，从获准的测试 Pod 验证 JustOneAPI 的 TLS 握手及证书，并检查内网目标、其他端口和未授权来源会被拒绝。TLS 验证不需要供应商令牌。

## Worker 怎么接

### 按节点标签选择下载出口

普通池用 `egress-proxy=enabled`（Node01、Node03），优先下载池用 `egress-proxy=download`（Node02）。两个值互斥，每台节点只运行一份 3proxy。普通服务沿用 `egress-proxy.net-ops:3128`。下载池沿用各环境的 CONNECT 规则和 Pod 来源范围，标签控制 Service 路由，具备来源权限的其他 Pod 也可显式指定该代理。节点自身公网连接和 Nginx 入口由宿主管理。

普通池用 `overlays/<环境>`，下载池用 `download/<环境>`，环境取 `test` 或 `production`。两个清单共享对应环境的基础资源、镜像和 ACL。按环境先应用普通池再应用下载池，配置变更时同步应用两者。每个环境至少保留一个普通节点，按需标记零到多个下载节点，Service 自动选择就绪实例。确认普通池有其他就绪实例，并安排长连接重连后，再切换节点标签。

```sh
kubectl --context "$ACK_CONTEXT" apply --dry-run=server -k download/test
kubectl --context "$ACK_CONTEXT" apply -k download/test
kubectl --context "$ACK_CONTEXT" label node "$DOWNLOAD_NODE" egress-proxy=download --overwrite
kubectl --context "$ACK_CONTEXT" -n net-ops get endpointslices -o wide
```

在已包含下载优先逻辑的 Worker 上单独配置 `WORKER_DOWNLOAD_HTTPS_PROXY=http://download-proxy.net-ops:3128`。保留原 `HTTPS_PROXY`、`NO_PROXY`。仅经过代理的公网 IPv4 HTTPS 443 文件下载尝试优先池，连接建立超过 2.5 秒或响应前连接失败时使用普通池。收到源站响应后不切换，后续下载重新尝试优先池。回退配置时先移除 Worker 的专用变量，随后把节点标为 `egress-proxy=enabled`。每次切池都要核对 EndpointSlice 实际就绪地址。

### 通用代理

在 Worker 所在命名空间创建 [代理环境变量 ConfigMap](examples/worker-proxy-env.yaml)，在 Worker 的 Deployment 容器 `envFrom` 中加入：

```yaml
- configMapRef:
    name: egress-proxy-env
```

测试环境已有受控 `worker.env` 时，也可以按[现有配置同步流程](../README.md#首次准备集群)只更新该角色的三个代理变量。同步后单独滚动更新 Worker，后续创建的 Pod 自动继承配置。使用 `worker.env` 回滚时，先在源文件和集群中恢复原配置，再重启 Worker。示例的 `NO_PROXY` 包含测试环境的内网 OSS 和 ACK VPC API 地址，按实际环境补齐其他内网服务。在测试环境用 Worker 验证 JustOneAPI、短链接跳转和内网 OSS。

其他需要调用公网 HTTPS 的 Deployment 或 Job 可以引用同一份 ConfigMap（跨命名空间时在各自命名空间创建）。如果原先通过宿主机中转 URL 调用供应商，切换时恢复供应商原 URL 并启用代理。如果原先已经使用 `HTTPS_PROXY`，更新代理地址即可。迁移前确认供应商是否限制来源 IP，各节点的公网出口 IP 可能不同。等调用方验证通过后再下线旧出网路由。

供应商凭据继续由应用持有。代理不解密 TLS，也不记录 URL 路径、查询参数和请求头。

## 日常管理和复用到正式集群

新增公网 HTTPS 443 域名无需发布代理。需要修改代理设置时，Server CI 校验来源范围和额外 CONNECT 规则、渲染两个环境，并在隔离网络中运行代理回归测试。合入后对目标集群执行该 overlay 的 `apply -k`。配置变化会触发代理滚动更新。业务 Pod 保留同一个地址，代理更新时单节点上的新连接可能短时失败。

新的正式集群复用同一个 `base`，填写 `overlays/production/clients.txt`，核对节点出口、镜像和边界后，用正式 context 运行对应的 `apply -k`。所有集群可以使用相同的 Service 名称。授权范围按来源网段定义，同网段有多个信任域时应先隔离来源。
