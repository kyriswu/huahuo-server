# 本地开发

所有命令在 Server 根目录执行。App `../huahuo-ai` 只读；不在父目录创建 workspace，不运行 Flutter build/pub get/test。项目通过 Volta 固定宿主 Node 26.11.0 和 pnpm 10.15.1；编译、测试和运行的 Docker 工具镜像固定为 `node:26.12.1-bookworm-slim`。

## Compose 快速启动

首次按 README 初始化 `huahuo-server-local` 项目，使用独立 PostgreSQL 和 Redis、API 3000 和 Admin 3001。生成的 `.env` 默认设置 `PROCESSING_NODES_ENABLED=false`。本地验证码使用现有飞书测试群，Webhook 地址和可选签名密钥填写在本机 `.env`。 [首次准备](../../README.md#首次准备) · [短信配置](sms.md)

## 直接运行源码

需要热重载或断点时，用本机 Node 跑需要调试的角色。使用专用的开发 PostgreSQL 和 Redis，或者用下文的可选 Compose 配置启动这两个依赖。联调真实入口、SSE 和 Pod 交接时，把提交发布到测试集群。 [测试集群部署](../../deploy/k8s/README.md)

从仓库根目录执行 `pnpm install --frozen-lockfile`。首次把 `.env.host.example` 复制为 `.env.host`，填写独立开发库、Redis 地址和凭据，再在不同终端执行需要的命令。

```bash
pnpm dev:local api
pnpm dev:local worker
pnpm dev:local scheduler
pnpm dev:local admin
```

本机直接运行 TypeScript，测试 Pod 运行相同入口编译后的 JavaScript。本机修改相关源码时会重启进程。默认监听本机回环，API 3000、Admin 3001、Worker 3100、Scheduler 3101。只测 HTTP 时先起 API，要验证异步任务时再起 Worker 和 Scheduler。命令支持第二个参数选择配置，例如 `pnpm dev:local api .env.host.isolated`。端口冲突时改对应的 `API_HOST_PORT`、`ADMIN_HOST_PORT`、`WORKER_HOST_PORT` 或 `SCHEDULER_HOST_PORT`，并让 API 和 Admin 的公开 URL 匹配所选端口。

- API 用 `DATABASE_API_URL` 或已有的 `DATABASE_URL`。其他角色用各自的 `DATABASE_ADMIN_URL`、`DATABASE_WORKER_URL`、`DATABASE_SCHEDULER_URL`。本地角色共用开发 Redis 地址和开发队列前缀。
- 在独立本机库更新或首次建库时，从 `.env.host.migrate.example` 创建 `.env.host.migrate`，填写同一本机库的 `huahuo_migrator` 账号。执行 `pnpm db:sync:local --check` 查看当前版本和待应用迁移，再执行 `pnpm db:sync:local`。命令读取这两份宿主配置，核对本机回环地址、端口和库名。迁移记录冲突时停止并保留原库。
- 团队通知以通过测试验收的 `test` 提交 SHA 为准。同步到该提交的干净工作区后执行本地迁移，功能分支草稿在独立本机库验证。重新分配已在私人开发库执行的草稿编号时，用另一份本机库重新验证。
- `curl -fsS http://127.0.0.1:3000/health/ready` 可以检查本地 API。宿主调试同样可在 `.env.host` 私下配置飞书测试群。只验证启动时可用无发送权限的测试配置，验证码发送和鉴权按对应接入路径验收。
- 需要断点时，可用 `node --watch --inspect=127.0.0.1:9229 --enable-source-maps --import tsx deploy/local/run.mjs api`，让 IDE 附加到 9229。调 Admin 页面时，`pnpm build:admin-ui` 构建静态页面后使用本地 Admin 的同源入口检查登录。
- `pnpm typecheck` 和 `pnpm test` 直接在本机运行。需要数据库、队列或迁移集成测试时，`pnpm test:integration` 使用隔离临时依赖。

### 可选的本地依赖

如果机器上已有可用的专用 PostgreSQL 和 Redis，在 `.env.host` 填好地址即可。用 Compose 另起这两个依赖时，基于 `.env.compose.local.example` 准备私有的 `.env.host.deps`，让其中的数据库账号密码与 `.env.host` 的回环连接串对应，再运行以下命令。

```bash
docker compose -p huahuo-host-dev --env-file .env.host.deps \
  -f compose.yaml -f deploy/local/compose.deps.yaml --profile local-db \
  up -d --wait postgres redis
```

该项目只启动两个基础依赖，宿主通过 127.0.0.1 的 15432 和 16379 访问。应用进程仍由上面的本机命令启动。数据目录按 `huahuo-host-dev` 项目独立管理。

## 既有 Compose 环境联调

历史 Compose 配置可能仍引用测试环境的数据库或云资源。使用这些配置前核对目标数据库、队列和凭据。新环境从 `0001` 按编号顺序建立，已有环境只追加待执行迁移，已执行 SQL 与 checksum 冻结。

1. `node scripts/preflight-local.mjs` 检查目录与本地 daemon；`bash scripts/ensure-docker-local.sh` 默认不启动、不切 context。Desktop 未运行时可显式 `--start`；现有 Colima 不可达时脚本拒绝启动另一运行时。
2. `docker build --target tooling -t huahuo-server-tooling:p01 .` 创建工具镜像；仅 Server 挂载的 `bash scripts/tooling.sh install --frozen-lockfile` 安装依赖（工具标签沿用 P01，不代表业务镜像版本）。
3. 复用连接到阿里云 PostgreSQL 的既有配置时，沿用对应环境文件和数据库账号，`COMPOSE_PROFILES` 留空。需要不同端口时修改本项目 `API_HOST_PORT`、`ADMIN_HOST_PORT` 和对应的公开 URL。模板见 [.env.compose.cloud.example](../../.env.compose.cloud.example)。
4. `node scripts/app-reference.mjs`（即 `pnpm app:reference`）建立阶段基线。默认读取 config/app-reference.local.json，不存在时读取 example；相对路径基于 Server。`node scripts/app-reference.mjs --diff` 不更新基线，发现变化返回 1。
5. `pnpm compose:validate` 校验配置。四个业务角色和 Redis 就绪且一次性 migrate 成功退出，才完成全栈联调。共享测试库的迁移由测试发布流程执行。本机独立库用 `pnpm db:sync:local`。

## 开发与验证

- `bash scripts/tooling.sh typecheck` / `lint` / `build` / `test`；typecheck 覆盖 src/tests，lint 覆盖 src/tests/宿主 mjs。
- `node scripts/verify.mjs`（`pnpm verify`）：仅供独立本地测试栈，容器内执行 typecheck、lint、build、unit、contract，随后宿主启动真实 PG/Redis 测试，验证 local/cloud Compose。检测到当前 API 连接云 PG 会失败关闭，不启动测试或重启业务角色；不要为运行旧测试而把当前业务栈切回本地。依赖缺失即失败，不跳过集成测试报全绿。
- `node scripts/integration.mjs`（`pnpm test:integration`）：使用本机已有 `postgres:17.9-bookworm` / `redis:7.4.8-bookworm` 镜像（`--pull=never`），启动独立 tmpfs PostgreSQL 与不持久化 Redis，端口仅映射到回环随机端口；复用 `infra/postgres/init` 创建角色，测试库 `huahuo_test_*` 与每个角色的 32 字节随机凭据仅本次使用。不读取 `.env`、不继承模型或业务凭据，供应商默认 disabled，测试显式 Mock。finally 根据捕获的容器 ID 和本次归属 label 清理临时容器及 `0600` 凭据文件，不删卷、不连接开发/云库；不需要启用旧 `local-db` profile。
- `pnpm test:integration --milvus` 追加独立 Milvus 验证。先拉取 `milvusdb/milvus:v2.6.26`，测试运行器只使用本机已有镜像。Milvus 的数据放在临时容器的 tmpfs，端口仅绑定回环随机端口，测试使用确定性 Embedding。
- `node scripts/container-isolation.mjs`（`pnpm test:container-isolation`）：逐个停止/恢复四角色及 Redis，检查同伴不中断、退出0、503/200、自动恢复、共享卷和路由/镜像边界。它与 E2E 共用旧本地测试栈检查，不允许操作已连接云 PG 的运行角色；只在独立本地测试环境执行。
- Volta 管理的 Node 26.11.0/pnpm 10.15.1 宿主可运行 `dev:api-server` / `dev:admin` / `dev:worker` / `dev:scheduler`（tsx）及对应 `start:*`（编译产物）。新机器先执行 `volta install node@26.11.0`，首次使用 pnpm 时启用 `VOLTA_FEATURE_PNPM=1` 并安装项目 pin 的 pnpm。必须自行提供角色环境；`.env.host.example` 是可选调试模板，默认 PG/Redis 不发布宿主端口。
- P02 已实现 App 登录/管理员身份；P03 已实现持久任务、Outbox、BullMQ Worker/Scheduler 和 demo.digest 基础设施 fixture。真实 AI/ASR/支付/通知仍不可用，不要把 demo.digest 当供应商成功。

## 迁移与数据

`pnpm db:generate descriptive_name` 生成待审查 SQL 文件。迁移锁有等待上限，每个文件在一个事务内执行，已应用文件的 checksum 不可变。日常本机操作用 `pnpm db:sync:local`。`pnpm db:migrate` 读取根目录 `.env`，仅用于已核验目标的旧 Compose 流程。

本机更新代码后按顺序执行：

```bash
pnpm db:sync:local --check
pnpm db:sync:local
pnpm dev:local api
```

确认新迁移成功后才启动新代码。四常驻入口从不自动迁移。测试数据由隔离测试自身创建和清理，不提供空操作的开发 seed 命令。

`compose:down` 不带 `-v`，保留卷；`infra:up` / `infra:down` 仅启动/停止本项目 Redis。禁止 prune、down -v、重置凭据或操作未知旧卷。PG 初始化仅空卷运行；修改 env 不会轮换库密码。

## 云 PG 与地址

`pnpm compose:validate` 使用根目录 `.env` 检查拓扑。云端联调使用对应配置文件，角色 `DATABASE_*_URL` 优先于 `DATABASE_URL`。实际云连接需准备账号、库、schema 权限、可信 CA 和真实 URL。生产使用 `DATABASE_SSL_MODE=verify-full`，连接串应省去 `ssl` 参数。云管理员可参照 `infra/postgres/init` 准备迁移与应用角色权限。

宿主 API=127.0.0.1:3000，Admin=127.0.0.1:3001；业务 PG 地址来自 `.env`，容器内部 Redis=redis:6379（不能使用宿主 127.0.0.1）。池预算 API10 + Admin5 + Worker10 + Scheduler3 = 28，迁移1；每扩 Worker 都增加10。Redis AOF/everysec/noeviction/maxmemory256MB，容器512MB；逻辑DB不是安全隔离。

App 使用 `HUAHUO_SERVER` 指定服务根地址，例如 `http://127.0.0.1:3000`。App 自己添加 `/api/v1` 前缀，Debug 支持回环 HTTP，其他地址使用 HTTPS。受保护接口仍由现有可信鉴权入口代理。Admin 继续监听本机回环。
