# Admin 日志对话

从右下角打开排障助手，拖入一份 ZIP、JSONL、NDJSON、LOG 或 TXT 日志后输入问题。也可以在「用户日志」直接点一条记录的「分析」。助手逐轮回答；有现象但没有根因时会说明具体原因不清楚。更换日志后开始新的对话。

Admin 校验登记记录、当前账号权限、设备日期和 OSS 对象版本。手动 ZIP 会与同账号同日期、同大小的登记对象逐字节核对，匹配后自动关联后台记录。其他附件直接用于本地事件分析。短期缓存按管理员会话隔离，并限制占用字节数。

读取时保留成功、普通和错误事件，以及客户端合并次数和设备时区。较大的文件在 Admin 内按本轮问题扫描所有记录，传给既有 Harness 模型的是原始问题、最近几轮对话、有限摘录和关联事实。排障对话按原值检索和显示手机号、追踪号、链接、路径等字段。此前已经替换的内容需要从原始来源重新读取。模型不能直接访问数据库、OSS 或监控凭据。相同账号与追踪号可跨任务类型查询；用户主动给出时间时，也可按设备时区缩小范围。时间匹配和追踪号匹配分别标明。候选归属不明确时，回复直接说明能够确认的范围。

业务库用独立连接账号，启动查询事务使用 READ ONLY，每轮校验角色、数据库和实际写权限。所有查询由固定 SQL 和参数完成。Loki 按本环境、服务和已经核对归属的任务或资源 UUID 查询，且在返回后复核日志标签和 JSON 身份。没有可核实的关联时保留未查或无匹配状态。共用 ACS 或监控中心不会改变业务账号的查询范围。

正式环境的开关当前关闭。后续接入需独立数据库凭据、环境专用密钥以及只读监控入口。

## 测试环境配置

先由授权维护者在实际测试 RDS 创建普通登录账号 `huahuo_diagnostics_test_reader`。使用本实例的授权管理账号执行 [列级授权 SQL](../deploy/k8s/diagnostics-reader-grants.sql)，并确认数据库名与现有测试 Admin 配置一致。该账号不需要访问原文件名、资产正文、任务输入或任何业务写入操作。禁止使用业务运行账号代替。

在现有测试 Admin 私有配置中准备下列变量。签名密钥与 Harness 的测试 Signing Key 一致，实际值只保存于私有 Secret。

| 变量 | 用途 |
| --- | --- |
| DIAGNOSTICS_ENABLED | 测试环境开关，默认为关闭 |
| DIAGNOSTICS_DATABASE_URL | 专用 PostgreSQL 登录 DSN，数据库目标与本环境业务库一致 |
| DIAGNOSTICS_HARNESS_ORIGIN | 测试 ACK 内网 Harness 诊断 Service |
| DIAGNOSTICS_DEV_ORIGIN | 可选，测试 Harness 管理后台的 HTTPS 源地址，本机可用回环 HTTP |
| DIAGNOSTICS_DEV_SERVICE_ORIGIN | 可选，测试 ACK 内部转交地址，仅允许 `http://huahuo-harness.ns-applications.svc.cluster.local:4111`。浏览器链接仍使用管理后台地址。 |
| HARNESS_DEV_SIGNING_KEY | 可选，研发任务专用密钥，32 至 256 个非空白字符，与诊断密钥分开 |
| DIAGNOSTICS_SIGNING_KEY | 此环境的独立签名密钥 |
| DIAGNOSTICS_LOKI_ORIGIN | 本环境可访问的 Loki 内网查询地址 |
| DIAGNOSTICS_LOKI_TOKEN | 若现有查询入口要求认证，填仅查询凭据 |

先按 Harness 的测试诊断发布入口发布诊断进程并核对健康。Admin 正常测试发布后，在目标 Admin 容器执行 `node scripts/release/changes/20261222-readonly-diagnostics/verify-diagnostics.mjs`。脚本只核对专用角色的有效权限、查询零行的数据库接口、固定问句的 Harness 接口以及针对随机 UUID 的 Loki 查询。

## 创建研发任务

测试环境启用 Harness 研发任务后，在两端设置同一份独立的研发签名密钥，并在 Admin 配置 Harness 管理后台地址。拥有日志读取权限的飞书管理员可以在已完成的回答下点击「创建研发任务」。后台核对会话和权限，转交脱敏的问题及结论摘录、项目建议和证据引用。相同回答重复提交返回原任务。点击「查看研发任务并审批」，在 Harness 以同一飞书身份确认计划并批准模拟执行。验证时应能看到待审批、模拟执行中和模拟完成的事件，模拟报告列出项目参考版本和待检查项。

## 持续调查

从 Admin 右下角可以直接提问，也可以拖入日志和多张截图，或从剪贴板粘贴截图。登记日志的“分析”打开该日志所在的对话。测试 Admin 在已有队列 Redis 的独立前缀存放附件与调查进度，保留十二小时。浏览器只记住随机对话编号。每个问题有独立请求编号；每次模型选工具及每次读取都会保存。进程退出后其他 Admin 实例可在租约到期后接续。读取和展示都重新校验管理员会话和日志授权。

模型按问题调用日志全文检索、代码搜索、按行阅读、业务记录查询和测试 Loki 查询。共享监控里的账号级数据按已验证标识关联；只有接口、状态码与时间时可查环境限定的请求计数。每个版本的代码包含仓库、提交和文件行号。更新代码索引时分别运行 `node scripts/diagnostics/index-code.mjs app <checkout> <commit> <output>` 和 `server` 对应命令，将输出以私有权限放入测试存储前缀下的 `diagnostics/source/<digest>.gz`，把返回的提交与摘要更新到 `code-index.ts`。Admin 对来源只执行读取并核对摘要。
