# Node01 主机终端接入准备

该功能仅用于测试环境中已指定的 Node01 ECS（北京，实例 `i-2zeaydxol26pp3dxg1ak`），以云助手现有 `ecs-assist-user` 登录。默认关闭。负责人的当前授权仅覆盖代码与配置准备，以下云端步骤需在获得后续授权后执行。

- 核对测试 ACK 集群 `cluster-PaU9Uf` 的 RRSA OIDC 和 Node01 云助手 Session Manager 状态，确认目标实例运行且 Agent 支持会话管理。RRSA 当前尚未开启。[云助手会话管理](https://help.aliyun.com/zh/ecs/user-guide/connect-to-an-instance-by-using-session-manager-2/) · [ACK RRSA](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/use-rrsa-to-authorize-pods-to-access-different-cloud-services)
- 获得授权后，在测试 ACK 开启 RRSA。记录实际 OIDC 提供商 ARN 和 issuer URL，核对名称 `ack-rrsa-c9a2fc630daa742ee85b5d0e2e7bbbaac`。按 `rrsa-trust.json.template` 建立专用 RAM 角色 `huahuo-admin-test-node01-terminal`，信任范围固定为 `ns-applications/sa-huahuo-admin-pod-reader`。
- 用 `ram-policy.json.template` 创建该角色的权限策略。只允许指定 Node01 创建和关闭终端会话，且开始会话的 OS 用户限制为 `ecs-assist-user`。`EndTerminalSession` 用于关闭会话及使连接 URL 失效。[开始终端会话](https://help.aliyun.com/zh/ecs/developer-reference/api-ecs-2014-05-26-startterminalsession) · [结束终端会话](https://help.aliyun.com/zh/ecs/developer-reference/api-ecs-2014-05-26-endterminalsession)
- 确认应用镜像包含 Node01 终端代码，再将 `admin-rrsa-patch.yaml.template` 中的账号 ID 替换成实际 RAM 账号，和受保护的测试部署控制配置协调后，仅应用到 `ns-applications/huahuo-admin` Deployment。由现有 ServiceAccount 投射 OIDC Token，Admin SDK 使用显式 OIDC 角色模式取得短期 STS 凭证。
- 实际验收时先检查后台出现 `Node01 主机终端`，连接并使用无副作用的 `whoami`、`printf` 验证身份和交互输出，再关闭会话并检查审计事件。核对关闭后原云助手连接失效。

会话管理本身免费，暂不配置额外的付费操作日志投递。现有应用审计表记录登录主体、会话打开/关闭和目标信息。应用连接凭据、命令以及输出均不进入应用审计。Node01 终端会话和 Pod 会话共用现有会话限制及登录校验。生产环境无此能力。
