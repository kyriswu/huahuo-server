## P11 外部世界采集 P0

按配置变更和分钟刷新来源，保留分页、撤回与文章调度频率。去除远程取材入口的重复查询，仅为新增作品缓存地址，新分配的原文块及检索片编号直接插入。无新增迁移或配置，未部署。[资源消耗和回归记录](acceptance/external-world-collection-p0.md)

## P11 外部世界基础设施复盘

修复重建写入当前可见版本、目录覆盖、撤回受阻、重复采集和错误证据回读。以相同的 110 项隔离集成测试比较旧版和本轮代码，失败从 12 项降至 0。无新增迁移，未部署。[审计和验证记录](acceptance/external-world-audit.md)

## P11 按二级主题采集

后台、调度、供应商查询统一改用二级主题。资讯继续按三级标签打标。已完成本地升级和隔离测试，未部署。[验收记录](acceptance/external-world.md#二级采集与三级打标验收)

## Web 与桌面端本地联调

同仓新增 `web-ui/`、`electron/` 和可选的 `huahuo-web` 服务。Electron 仅打开花火网页。已在 macOS 验证浏览器与桌面端显示相同内容、同步刷新和关窗退出。现有 H5 与客户端 API 保持不变。业务接入、Windows 实机验证和上线发布待完成。[开发与验证范围](web.md)

## P14 后台用户列表录音卡 SN

用户列表直接查询 `recorder_bindings` 展示当前绑定的全部录音卡 SN。测试环境运行账号已有查询权限，无新增迁移，发布范围仅 Admin。[验收记录](acceptance/admin-users.md#录音卡-sn2026-12-23)

## 图片与录音卡默认标题测试发布

已从旧开发分支移入最新 test，迁移 0081 仅扩展任务类型约束，不改资产表。图片解读和录音卡转写后异步替换默认标题，版本变化或失败保留原标题。[验收与发布证据](acceptance/content-asset-titles.md)

## 实时语音 STS 代理修复（2026-12-23）

已定位测试 API 缺少代理且无法公网直连。修复版本 `5fb42e57` 已通过发布 #51252632518，仅 API 更新，五个服务均就绪。新测试容器实际适配器真实 STS 签发 176ms、有效期 1800 秒。当前 Apifox 调试请求 317ms 返回 401，带有效登录的接口成功响应仍待复验；公共契约不变，Apifox 验证范围已同步。[证据](acceptance/tencent-realtime-speech.md#测试代理修复2026-12-23)

## P07 补充：腾讯云实时语音识别临时凭证（2026-12-23）

新增受保护的 STS 凭证领取接口，30 分钟有效期、按用户/会话隔离的 Redis 缓存、跨实例签发锁与限流；默认关闭，仅 API 加载永久密钥，无数据库迁移。最新测试代码的标准隔离升级演练及 16 项专项集成测试通过，115 项相关单元/契约回归通过。用户提供配置后的真实腾讯云 STS 已验证，测试版本 `b582fd84` 已通过发布 #51243916076，仅更新 API，五个服务均就绪；Apifox 接口 `551118569` 已同步并回读。带登录公网领取与客户端真机识别待验收。[接入与验收](acceptance/tencent-realtime-speech.md)

## 自由创作资产图文问答（2026-12-22）

自由创作详情页沿用 App 的资产 ID 引用。内部资产读取在校验用户和原文版本后复用模板图文解析及 OSS 原图签名，返回有序 `modelContent`。文章原文和资源引用保持原存储方式，文件及其他资产类型继续按现有方式读取。隔离 PostgreSQL/Redis 与 OSS 替身验证纯图、混排、原图签名、原文顺序、旧文本回执和跨账号拒绝；Agent 模型 HTTP 替身核对实际图片块。真实模型验收在双方测试环境发布后进行。无需迁移或新增配置，仅 API 服务需要滚动更新。

## P06 / P08 聊天回复沉淀

复用资产的 `source_id` 完成回复去重及历史状态查询，无数据库结构变更或历史回填。等待 App 接入及联调。[验收记录](acceptance/chat-history-management.md#聊天回复沉淀)

## P11 外部世界公共检索 P6（2026-12-22）

P5 已提交 `504ad498`。P6 通过同一 API 进程的独立双向 TLS 监听提供检索和回读，补充运行指标和调用方验收脚本。同一隔离索引回放 P5 的 150 道题，跨进程与进程内响应一致，1,500 条引用回读一致。测试环境真实调用方接入与长期运行待验收。默认关闭，未部署。[接入与验证记录](acceptance/external-world-p6.md)

## P11 外部世界公共检索 P5（2026-12-22）

P4 已提交 `f5e2dac6`。P5 新增离线评测与并发构建切换测试。新采 138 篇，120 题主集及 30 题诊断集。主集 60 道跨作品题首轮 Jev 找全 51 道，补搜一次与扩大首轮池均为 57 道，最多两次为 56 道。完成真实模型并发 1、5 对照和两种 10 万分块压力测试。保留默认关键词、授权后最多补搜一次，未部署。独立人工复核及按实体隔离的留出集仍待验收。[报告和原始度量](acceptance/external-world-p5.md)

## P11 外部世界公共检索 P4（2026-12-22）

已提交 P3 `a5ba26b3`。P4 实现正文关键词激活、按词补搜、交错合并、整轮重评和全依赖核验。实采样本 42 题中，首轮漏掉必要作品的 10 题补齐 8 题。开启 SAG2 后默认最多补搜一次，可显式设为零次或两次。总开关保持关闭，未部署，止于 P4。[样本构成、时延、费用和验证](acceptance/external-world-sag2.md)

## P11 外部世界公共检索 P3（2026-12-22）

完成可选的 Jev 证据判断与首轮重排。两轮实采语料对照中，21 道有答案题的首条正确数均从 18 提高到 21，前三条命中数不变。48 次真实重排平均增时约 411 毫秒。默认关闭，未部署，止于 P3。[结果、成本与适用范围](acceptance/external-world-jev.md)

## P11 外部世界公共检索 P0–P2（2026-12-22）

已完成按关键词检索、批量取证、原文引用回读和受信任内部调用入口。默认关闭，尚未部署。验收停在 P2。Jev 评分和 SAG2 补搜留在后续阶段。[实现、验证与限制](acceptance/external-world-retrieval.md)

## 外部世界与 test 分支集成（2026-12-22）

外部世界沿用已验证的同步切片器。文件正文保留 test 已使用的异步 splitSourceSpans、取消信号及规则版本，历史对照只适用于原开发分支。开发分支的 0074 在这里顺延为 0079，原有 0071 至 0078 不变。

## 外部世界按平台选择供应商（2026-12-21）

管理端可分别选择三平台的搜索、详情和备用详情，B 站默认优先使用 JustOneAPI，缺少音轨时由 TikHub 按分 P 取流。原采集配置 JSONB 保存策略，无新增迁移。通过 1,925 项单元与契约测试、78 项隔离集成测试。在本地关闭采集时验证供应商切换及恢复，用真实主题完成 JustOneAPI 搜索和两条音频解码。未发布到集群。[实测范围和操作说明](acceptance/external-world.md)

## 外部世界 B 站下载复测（2026-12-21）

本地候选已验证首 P 音轨切换。原来受阻的两条作品均已转写并入库，3 个分块可回读。按球员姓名可检索，按“网球”未命中。已恢复关闭的本地计划，未部署至集群。[取流策略与实测证据](acceptance/external-world.md)

## P11 外部世界数据基础

外部世界基础模块已经接入后台三级主题的远程采集。抖音、小红书和 B 站按平台与主题分页，作品去重后取图文正文或音轨转写，按篇保存到 Manticore 并切片。使用 0079 四张协调表与三张 RT 表。远程采集默认关闭，未部署。1,886 项单元与契约测试、67 项隔离集成测试通过。本地真实联调结果见上文。下一验收点为目标转写镜像与三平台的小批量联调。[数据层验收](acceptance/external-world.md)

## 资产来源与列表筛选（2026-12-21）

[五个资产创建入口](content-assets.md#创建资产时提交来源)要求客户端提交来源。列表按六个来源返回十二个类型组合，直接从两项 AppConfig 读取图标。测试分支基线保留创建时间倒序、批量卡片补查及后台读取限流。历史来源保持原值。未修改 App 或历史数据，未部署。

在测试基准 `ddea5264` 上通过 CodeGraph 和源码核对列表、创建、上传和链接任务。类型检查、ESLint、构建和 1,889 项单元及契约测试通过。最初三个旧测试请求漏传来源，修正后在独立 PostgreSQL 和 Redis 上重跑 18 个集成文件，492 项通过、12 项按条件跳过。外部提供方使用替身。

本地在临时库从 0074 升至 0075，常规演练及额外的维护模式演练均通过，重复执行未新增迁移。0075 仅为有效资产建立来源与创建时间分页索引。核验索引有效、角色权限及无物理外键。用户已与 App 开发确认六来源必填，旧请求会收到 400。测试环境仍需负责人确认停写并启动维护流程，尚未在目标环境验收。

## 外部世界管理后台（2026-12-21）

后台支持三级标签维护、飞书 Excel 导入、采集时刻和小红书、抖音、B 站的主题配额。0071 从测试库原有 0070 追加三张表，默认不采集。 [验收说明](acceptance/system-tags.md)

## 声纹匹配结算后发布逐字稿（2026-12-18）

以 `origin/test@ff57143` 为起始基线，复用 `voiceprint.match-transcript` 与 ASR 原任务续跑，收到转写回执后继续保持资产处理中。存在候选与独讲片段时，整轮匹配预算为 60 秒，匹配结束、部分识别或零命中均按已确认结果发布逐字稿，无候选与短音频直接发布。超时使匹配尝试失权，迟到结果不能覆盖正式逐字稿。无需数据库迁移。[验收与发布流程](acceptance/voiceprint-milvus.md#匹配结算与逐字稿发布2026-12-18) · [契约](contract-compatibility.md#声纹匹配结算与音频详情2026-12-18)。

同步 `origin/test@142a236` 后，完整构建、类型检查、Lint、1,785 项单元及契约测试通过。真实隔离 PostgreSQL/Redis 的 FunASR 工作流 60 项通过，声纹专项 28 项通过，模型、向量存储、云算力及 OSS 使用替身。验证正常命中、全部未命中、空名单、语音不足、排队超时、部分命中超时、迟到结果、ACK 故障、录音卡和视频状态及链接子任务收尾。App 源码已只读复核，实际模型识别准确率和真机展示另行验证。发布前增加任务输入标记，供 Worker 先滚动、API 后滚动时识别旧任务；旧任务直接发布默认逐字稿。重新通过类型检查、Lint、构建和 29 项声纹专项集成测试（包含旧任务覆盖）。同步已发布的 PR #358（test `8f274ab`）并解决发布清单冲突，保留资产搜索功能，仍只更新 Worker 和 API；同步后类型检查、Lint 与构建通过。

## JevModel provider（2026-12-18）

通过现有 Jev 客户端接入 JevModel System One，按配置选择 provider，仅 JevModel 支持密钥列表轮询。增加 noul 的可选 true/false criteria，知识图谱按新 provider 的 8 题上限在 Worker 分批审核。真实示例的 `jev-1.16.0` 请求返回 402，切换本地配置至 `jev-1.14.0` 后三个密钥各发送一次，均返回 200 并通过客户端数据校验。[设计](jev-lib-design.md)与[验收](acceptance/jev.md)。

## Jev 直接 HTTP 调用（2026-12-18）

Jev Lib 单次调用最多发送一个上游请求，移除本地排队、Redis 许可、估算额度和内部重试。上游限流及过载错误携带重试提示交还业务调用方。Worker 的现有任务重试和 Scheduler outbox 调度接收等待提示。调用签名、题型、业务权限和成功响应沿用原契约。见[设计](jev-lib-design.md)和[验收](acceptance/jev.md)。

## Jev 授权与限流边界审计（2026-12-18）

Jev 在等待后和补发前复核用户会话或任务执行权。上游断流保留租约，迟到的未使用许可释放并发槽。重复申请和未确认冷却时拒绝发送。测试环境复用已有配置，未修改公开接口和数据库。[本地回归](acceptance/jev.md)在 `test@b0f6ad4` 上通过 1,745 项单元及契约测试、16 项隔离集成测试，未调用付费模型。

## 后台队列一致性与故障恢复（2026-12-18，本地验收）

以 `test` 的 `9e8e32d` 为基线，在开发分支 `codex/queue-audit-1217` 修复租约失权、重复取消、跨队列补投、周期触发器自愈、图谱排空和原子收尾、任务预留一致性及 FunASR 数据库时间边界。补投和领取按现有索引查找通知和任务，开放孤立投递、预留归属与月度结算等可用只读对账脚本检查。本轮无新增数据库迁移。修复源码提交 `91c91eb`，同步远端 `test@2a49781` 的合并提交 `86d5ecc`，最终回归候选 `6e29533`。

最终候选的 `pnpm verify` 八个检查步骤全部通过。Typecheck、Lint、构建及 1,734 项单元/契约测试通过。真实隔离 PostgreSQL/Redis 集成共 881 项通过（FunASR 53、其余 828，含 Jev 11），26 项条件跳过，零失败。本地与云 Compose 模板检查均通过。

真实独立 Worker/Scheduler 进程验收 6 项、同一临时 Redis 重启恢复、真实 Milvus 200 项以及 RAG diff 7 项通过。50 条历史通知补投每批数据库调用从 104 降至 5，100,000 历史任务和 5,000 待办的本地查询计划验证现有索引路径。转写间歇失败的原因、可控反例、未启用的专项夹具和测量边界见 [队列一致性验收](acceptance/queue-consistency-20261218.md)。

## 声纹录入质量观测与 App 流程统一（2026-12-18）

从 Server `origin/test@9e8e32d` 与 App `origin/main@3bf1a3d` 开始，在两个独立工作树完成联动。验收期间 Server 快进到新的 `origin/test@6b09907`，保留同期 Jev 变更。App 10 秒后可手动结束，14 秒自动停止，录入成功且名单仅有一人、识别尚未开启时由用户确认开关。Server 推理前校验 App 样本 10～15 秒，并沿用有效人声、削波和分段一致性门槛。细分任务错误码，SNR 和 RMS 仅写入声纹服务的 `voiceprint.enrollment.quality` INFO 日志。使用 `traceId` 关联 Worker 任务，参考值为 10 dB 和 -40 dBFS。帮助页按当前有效账号资格更新，Apifox 的新增、重录与任务详情说明已经回读。关联文档见[录入契约](acceptance/voiceprint-milvus.md#app-录入质量与提示2026-12-18)。

本机声纹服务 22 项 Python 测试通过，包含真实 CAM++ 同人与异人公开音频、App 标记时长边界和合成质量指标用例。12 秒公开样本的 SNR 为 22.76 dB、人声 RMS 为 -20.89 dBFS。降低音量后的同一公开样本 RMS 为 -46.52 dBFS，仍返回 HTTP 200。确定性低信噪比和音量用例记录 -2.50 dB、-50.31 dBFS，录入继续完成。真实设备阈值尚需采样标定。

Server 类型检查、变更文件 ESLint 和完整构建通过，声纹单元 17 项通过。隔离 PostgreSQL、Redis、Milvus 的声纹与 ASR 专项 20 项通过（46 项按筛选条件跳过），OSS、Worker 调用的模型和 FunASR 使用替身。扩展专项时发现公平派工测试遗留的合成任务占用后续测试的共享调度名额，已在该测试的隔离事务中清理自身夹具并恢复调度状态，复跑通过。起始基线的全量单元及契约首次与构建并行导致使用 dist 的 4 项用例失败，构建完成后该组通过。此后全量并行跑出现发布门禁和进程生命周期的启动超时（最后一次全量 1,719 通过、3 失败），两组相关测试以单 Worker、15 秒默认测试超时独立复跑均通过，共 39 项。同步最新 Server 基线后再次通过类型检查、完整构建、34 项声纹单元及 API 契约和 20 项声纹与 ASR 隔离集成测试。

App 相关文件静态分析无问题，录入与新手引导 42 项组件测试最终通过。测试使用上传、任务和录音替身，后续发布需进行 Android、iOS 真机录制与实际部署联调。本次使用本机隔离环境验收，发布尚未执行。

## Jev 公共库与内部调用（2026-12-18）

API Server 与 Worker 共用 [Jev 库](../src/lib/jev/index.ts)和 Redis 组织额度。支持多题分类、评分与是非概率。新增[内部入口](jev-lib-design.md)，未变更客户端契约。1,721 项单元及契约测试、11 项 Jev 隔离集成测试通过。真实 PostgreSQL、Redis，TypeSafe 使用本地替身。[四进程限流验收](acceptance/jev.md)

## 首页文档全文索引与聊天附件（2026-12-17）

正式首页文档的六类原件沿用统一解析器，解析完成后保存 `raw` 并触发现有资产向量及关键词索引。索引按资产正文技术上限处理。聊天附件沿用独立业务表 `chat_attachment_contents` 和每份最多 50,000 字符的授权读取接口。两条路径复用同一原件空间认领机制。

Server 类型检查、Lint、构建及 1,703 项单元和契约测试通过。真实隔离 PostgreSQL、Redis、Milvus 的知识库及文档集成用例通过，其中同一长 TXT 验证聊天只加载前缀、首页原件全文可召回、跨账号隔离和引用独立释放。Embedding 使用确定性测试替身。全量集成中的既有声纹调度用例单独复核中。

## 管理后台 Pod 调度历史（2026-12-16）

文档解析和语音转写的 Pod 调度页区分当前 Pod 与历史 Pod。Admin 用现有的 Kubernetes 读取权限每 30 秒记录文档解析和 ACK CPU Pod，保留最近 30 天的已观测历史。当前表展示可取得的 CPU 和内存用量，历史表展示最近一次记录的资源申请、上限和可取得的退出原因。ACS 复用已落库的 Pod 生命周期和实际 GPU 或 CPU 算力，沿用原有历史查询权限。两个页面的 Pod ID 支持复制完整值。[管理台](../admin-ui/src/workload-pods.tsx) · [迁移](../migrations/0061_admin_workload_pod_history.sql) · [回归测试](../tests/integration/admin-pod-history.test.ts)

类型检查、相关 ESLint、完整构建和 1,671 项单元及契约测试通过。隔离 PostgreSQL 从 0060 升至 0061，复跑无待执行迁移，所有角色数据库验收通过。FunASR 组 51 项通过，其余集成组完整复跑 786 项通过、27 项按条件跳过。最初出现的 Redis TTL 断言偏差在隔离复跑中通过。本机 Chrome 使用模拟 API 验证了两个 Pod 调度页、Pod ID 截短和刷新后 GPU 切换到 CPU 的显示。CodeGraph CLI 在当前工作树不可用，已沿源码核对入口。测试环境尚未发布本次变更。

## App 内容配置展示和复制 OSS 地址（2026-12-16）

已保存的图片和文件在列表及编辑页显示 OSS 原地址，编辑页另提供 1 小时临时访问链接。仅在管理端按字段返回地址，不改动原始记录、App 读取契约和存储权限。[后台控件](../admin-ui/src/config-fields.tsx) · [明细接口](../src/modules/app-configs/template-store.ts) · [集成测试](../tests/integration/app-configs.test.ts)

开发提交 `d713f0f` 通过 CodeGraph 和源码核对管理端调用链。开发分支验证结果如下。类型检查、Lint、构建、1,675 项单元及契约测试、65 项隔离集成测试通过。PostgreSQL、Redis 使用独立临时实例，OSS 使用替身。Chrome 通过打包后的后台与只读模拟数据验证图片及文件的原地址复制、临时链接复制、长地址换行和移除后隐藏，未连接真实 OSS。

## App 内容配置单文件上限调至 200 MiB（2026-12-16）

由开发提交 `5716f7d` 移入后台上传改动。图片和文件默认上限为 200 MiB，保留字段中已指定的小上限，已绑定的模板允许调高上限。大文件按 4 MiB 分片传输，支持进度和取消。服务端校验会话、字段、分片及版本后合并 OSS 对象。明细 JSON 仍限制为 16 MiB。App 读取接口、既有文件地址、数据库结构、环境变量与队列不变。[上传实现](../src/modules/app-configs/uploads.ts) · [契约说明](contract-compatibility.md) · [测试](../tests/integration/app-configs.test.ts)

按测试发布回执 `d7ec773` 准备，仅切换 Admin。该版本相对上一次核对的 59 条迁移未变。开发分支使用独立 PostgreSQL 和 Redis，OSS 为替身，覆盖 200 MiB 整、超出 1 字节、WebP 文件头、取消后重试和失败回滚。真实 OSS 读写留待测试环境试传。

## 测试环境停用首页轮播图专用接口（2026-12-16）

从开发提交 `470b256` 移入 API 和后台停用代码。移除 `GET /api/v1/home/banners`、专用管理页面和后台读写接口。Apifox 已删除旧条目。[配置接口](contract-compatibility.md#首页轮播图2026-12-16)使用登录后的 `GET /api/v1/app-config/homeBanner` 和 `data.homeBanner`。[App 源码核对](app-reference.md)显示旧版仍会访问已停用路径，首次请求出错时不展示轮播，刷新失败时沿用已加载内容。旧地址返回 404，新地址的鉴权和响应由[集成测试](../tests/integration/app-configs.test.ts)覆盖。

测试库只读检查发现 `home_banners` 有 11 条记录，其中 7 条上架、4 条软删除。新配置已发布，含 7 条上架明细。两组记录的跳转字段存在差异。本次先移除所有旧表调用方，保留原表、记录和 OSS 对象，不执行开发库的空表迁移。清理前必须确认历史数据处置范围并复核运行、回退版本。

已只读核对测试环境成功记录 `11b9fa1`、五个服务镜像和 59 条迁移的校验和。类型检查、Lint、构建和 1,670 项单元与契约测试通过。临时 PostgreSQL 和 Redis 的 58 项集成测试通过，OSS 为替身。0059 到 0059 演练及重跑均无新增迁移。

## App 内容配置模板一期（2026-12-16）

测试候选从开发提交 `4962718` 独立移入 App 内容配置，未包含聊天功能。同步 Worker 预检之前，两组隔离 PostgreSQL、Redis 测试合计通过 823 项，26 项按条件跳过。以测试环境实际成功版本 `0c1d8f6` 为基准后，类型检查、Lint、构建和 1,677 项单元与契约测试通过。重新演练 0056 到 0057，再次执行无新增迁移，数据库验收、零物理外键、旧版读写、模板与首页轮播图等 51 项通过，5 项依赖 Milvus 的测试按条件跳过。OSS 使用本地替身。

公开接口支持[批量读取指定配置](contract-compatibility.md)。`GET /api/v1/public/app-config?keys=filter_icon_url,supportContact` 与重复传 `keys` 均在数据库中一次筛选，只返回已发布且公开的匹配键。已复核调用方和 App 源码，更新并回读 Apifox 原条目。类型检查、相关文件 Lint、构建、1,675 项单元与契约测试、33 项隔离 PostgreSQL 和 Redis 集成测试通过。OSS 使用本地替身。预览 API 实测两种批量参数、部分命中、全部未命中、空参数、非法键、超量及原单键行为。

配置管理统一通过模板创建。移除后台直接写入值与上传单个文件的两个 PUT 路由。新建和历史配置绑定均使用 `POST /admin/api/v1/app-configs/:key/template`，仅历史配置绑定需提供 `expectedRevision`，原值从数据库读取。明细与文件统一经 `PUT /admin/api/v1/app-configs/:key/records` 保存。没有预置模板或自动回填，App 读取接口不变。

统一创建流程通过类型检查、改动文件 Lint、构建、1,674 项单元和契约测试，以及 32 项隔离 PostgreSQL、Redis 集成测试。OSS 使用本地替身。Chrome 实测新增配置时必须选择模板，首次保存数据前不公开，录入和编辑后按键读取结果与表单一致。已清理测试用的临时配置和模板。

管理后台入口调整为「配置 → App 内容配置」。桌面侧栏、移动端分类、面包屑和页面标题使用同一名称，原链接 `/admin#app-configs` 和管理权限保持不变。

已绑定的列表和对象模板支持[追加字段](../admin-ui/src/config-templates.tsx)。所有关联配置均无记录时可追加必填或选填字段。任一配置有记录（包括已下架的记录）时，新增字段只能选填。新字段出现在所有关联表单，既有明细与 App 快照不自动回填。模板更新和记录保存通过数据库行锁协调，管理台保存数据时校验模板版本。删除配置后重新读取引用状态，解除最后一处绑定即可编辑原字段。

追加字段改动通过类型检查、改动文件 Lint、构建、1,674 项单元与契约测试，以及 31 项隔离 PostgreSQL 和 Redis 集成测试。Chrome 实测在已有上下架记录的列表模板追加字段、更新单条记录，并确认删除最后一个绑定后无需手动刷新即可解锁。使用临时模板和配置验证。

新增 [`GET /api/v1/public/app-config/{key}`](contract-compatibility.md) 支持登录前按键读取公开配置，保留全量读取。管理台可复制按键路径。类型检查、改动文件 Lint、构建、1,674 项单元和契约测试通过。使用临时 PostgreSQL 和 Redis 运行展示配置、首页轮播图、聊天兼容性和无外键检查，29 项通过。Chrome 与本机 HTTP 实测核对了列表、预览和按键响应，确认登录后配置、未发布和已删除的键均返回 404。

在[管理台](../admin-ui/src/app-configs.tsx)通过「模板管理」定义单值、对象或列表，在「配置管理」选择模板、录入数据和预览。列表可以启用排序和上下架。已绑定模板允许修改文案、默认值和列表展示，修改已有字段标识或组件类型需复制模板。历史配置绑定兼容的单值模板后可编辑。[迁移 0057](../migrations/0057_app_config_templates.sql) 追加模板和明细表，未预置业务数据。[服务端](../src/modules/app-configs/template-store.ts)在同一事务内校验版本、保存明细、生成快照并记录审计。

CodeGraph 与源码复核了管理路由、模板读写、登录读取和管理台入口。类型检查、改动文件 Lint、构建及 1,673 项单元和契约测试通过。隔离 PostgreSQL、Redis 的 rest 集成组 774 项通过，26 项按条件跳过，含[展示配置回归](../tests/integration/app-configs.test.ts)、原轮播图、关系索引、无物理外键和迁移复跑检查。开发分支迁移演练从 0055 升至 0058，第二次无待执行迁移。文件上传使用本地替身。Chrome 在独立预览库验证了模板创建、绑定、表单、图片上传、排序、上下架、返回值和匿名访问范围。

## 音频转写正文索引（2026-12-15）

首次转写成功后，在保存正文的事务内按新正文版本调度索引。回调和轮询补取沿用同一入口，分段校对继续按全文更新。索引受 `features.contentAssetIndexing` 和 `rag.plainTextMaxChars` 控制。未回填历史资产。App 创建音频仍调用现有资产接口，请求和响应不变。[写回逻辑](../src/modules/content-assets/service.ts) · [索引说明](runbooks/document-ingestion.md) · [转写回归](../tests/integration/funasr-workflow.test.ts)

类型检查、改动文件 Lint 和 1,659 项单元及契约测试通过。第一次集成测试对校对后的两个段落误用了单一索引点断言，改为按发布顺序核对所有片段及新旧版本替换。隔离 PostgreSQL、Redis 下音频组通过 48 项，其余组通过 736 项、条件跳过 24 项。转写、Embedding 和索引存储使用本地替身，未连接线上服务。CodeGraph 未覆盖全部调用方，已对照当前源码核对。

## 资产编辑与图片笔记轮播（2026-12-15）

本次调整保留正文图片。新旧笔记均验证了正文保留一张、删除全部及清空后轮播仍按原顺序展示。单图、九图、解读失败及用户编辑与解读并发均有回归用例。首次运行发现旧图片标记与新增图片的错误码预期混淆，已分别断言 409 和 400。类型检查和改动文件 Lint 通过，单元与契约测试通过 1,659 项。隔离 PostgreSQL 和 Redis 集成组 rest 复跑通过 736 项，条件跳过 24 项。图片解读用本地替身，OSS 使用离线签名，未运行 App。CodeGraph 索引缺少轮播函数，备用 CLI 不可用，已沿源码核对调用方。Apifox 花火AI main 已回读[创建](https://app.apifox.com/project/8965877/apis/api-539018651)、[详情](https://app.apifox.com/project/8965877/apis/api-539018659)和[保存](https://app.apifox.com/project/8965877/apis/api-539018661)共 13 份响应示例。

正文和纲要统一由资产 PATCH 保存，可只改一栏或同时更新两栏。手改纲要保留已采用的模板。音频分段校对同步更新全文和正文版本。图片笔记独立保存轮播原图，同时保留正文图片，逐张在图下写入解读。正文删图不改变轮播。编辑正文、纲要时禁止新增图片，允许保留和删除本栏已有图片。沿用既有关联表，无需迁移或批量回填。[编辑契约](content-assets.md#编辑正文与纲要) · [App 接入](app-reference.md) · [统一保存回归](../tests/integration/content-asset-pagination.test.ts) · [图片用例](../tests/integration/content-asset-images.test.ts) · [音频用例](../tests/integration/funasr-workflow.test.ts)

花火AI main 的 [保存资产编辑](https://app.apifox.com/project/8965877/apis/api-539018661) 有 3 种分栏请求示例和 6 份响应示例。详情与纲要读取接口均指向资产 PATCH。音频单行编辑使用[转写分段校对](https://app.apifox.com/project/8965877/apis/api-548449854)。已核对 6 个现用接口的 23 份响应示例。

Node 26.11.0 类型检查、ESLint、构建和 1,659 项单元与契约测试通过。真实隔离 PostgreSQL、Redis 集成测试中，图片解读清理后复跑 rest 通过 735 项、跳过 24 项，统一保存时运行的 funasr 通过 46 项。[路由测试](../tests/unit/current-business-contracts.test.ts)核对正文和纲要的读取与保存入口。集成测试验证同时编辑两栏、清空单栏、幂等回放、过期版本冲突和音频分段校对。外部生成、转写与存储使用本地替身或离线签名，未运行 Flutter 或真机联调。CodeGraph 索引刷新失败，本机缺少备用 CLI。已用当前源码和集成测试复核路由与调用方。

## 资产详情分栏查询（2026-12-14）

先更新并回读花火AI main 的[资产详情](https://app.apifox.com/project/8965877/apis/api-539018659)响应、三份完整示例和关联说明。已新增并回读[读取资产纲要](https://app.apifox.com/project/8965877/apis/api-548131308)与[读取资产深度洞察](https://app.apifox.com/project/8965877/apis/api-548131309)的独立 GET 条目，核对了 12 份响应示例。同步更新了 11 个原接口的相关说明或字段定义。正文请求只加载 raw，App 用 rawPartRevisionId 标识原文版本，纲要与深度洞察分别查询和轮询。[分栏契约](content-assets.md#详情页按分栏加载) · [App 核对](app-reference.md)

Node 26.11.0 类型检查、相关 ESLint 和 1,626 项单元与契约测试通过。隔离 PostgreSQL、Redis 全量运行通过 718 项，跳过 10 项，录音重试的活动分配唯一约束和调度队列数量断言各失败一次。FunASR 工作流 43 项通过。按 CI 的 rest 分组另起隔离环境复跑通过 677 项，跳过 10 项，包含上面两项。生成服务使用本地替身，未运行 Flutter。

本期测试发布在已部署的 `b18682a` 基准上保留纯图片和链接导入现有行为，资产详情及分栏查询按 App 新契约返回。

## 直接上传纯图片（2026-12-14）

测试候选从已部署的 de509c0 移入图片解读和首次纲要处理改动。保留测试分支的正文格式、手动生成和链接导入行为。详见[图片资产](content-assets.md)与[客户端核对](app-reference.md)。Node 26.11.0 和 pnpm 10.15.1 下通过类型检查、Lint、构建及 1,649 项单元与契约测试。隔离集成组 rest 通过 715 项、条件跳过 17 项，funasr 通过 43 项。两组均以 0047 为基准完成升级演练，无新增或重复执行的迁移。使用真实 PostgreSQL 和 Redis，图片解读使用 Agent 替身和离线 OSS 签名。未做真机和付费模型验收。

## 录音卡转写超时后的手动重试（2026-12-14）

资产列表、详情、录音入库回执和重试提交共用[录音状态判断](../src/modules/funasr/recording-status.ts)。测试环境只读核对的 6 条历史录音均符合[重试条件](runbooks/funasr-compute.md)，其中 1 条有远端任务号。只验证状态，未发起真实重试。0045 只授予 API 读取算力分配状态列的权限，无需修改历史任务或重新上传原音。

使用 Node 26.11.0、pnpm 10.15.1 完成类型检查、Lint、构建和 1,601 项单元与契约测试。隔离 PostgreSQL / Redis 两组集成测试（`--ci-group=rest` 和 `--ci-group=funasr`）分别通过 661 项和 43 项，另有 10 项条件跳过。升级演练从 0044 升至 0045，重放无新增执行，校验了 API 列权限、实例主键索引及 public 业务表物理外键数为 0。[录音处理测试](../tests/integration/recording-processing.test.ts)验证实例释放前后、固定服务保护、未结束任务、历史记录保留、原音复用与并发去重。外部转写使用替身，未部署或进行真机验收。[App 核对记录](app-reference.md)。

## ASR 调用记录与 Pod 启动（2026-12-13，隔离验收）

Server 在转写任务结案时填一条调用记录，保留用户、资产、原始资源和音频资源 ID。Admin 的「用量与日志」提供只读筛选和用量汇总。单独的「Pod 启动」页沿用 ACS 分配记录，展示近 30 天的冷启动、运行时长、已交付任务数和退出状态。隔离 PostgreSQL、Redis 和回环 FunASR 覆盖了早到重复回调的一次性入库、筛选分页、同 Pod 多任务和 CPU/GPU 丢失后的日志。详见 [记录口径](acceptance/asr-usage-logs.md)。

## ASR 任务接力、异常收尾与回调传输（2026-12-13，本地与隔离验收）

保留现有任务、Outbox、Redis、租约、算力分配和 Kubernetes 排空策略。修复前复现了 Worker 过期返回后丢弃可取结果、旧 ACK CPU 等待超过执行期限、数据库与 Worker 时钟偏差导致重复投递，以及回调已入库仍占 ACS 名额。现在到期先核实原实例的结果，已入库的回执继续收尾。确认丢失才重投一次，连续丢失后明确失败。到期确认失败不会撤销已保存的结果。按原期限处理 ACK CPU 前应检查存量任务和最长录音的实际耗时。详见 [Worker 中断与任务接力](runbooks/funasr-compute.md#worker-中断与任务接力)。

| 隔离场景 | 核对结果 |
| --- | --- |
| 同一 Redis 队列，真实 Worker 子进程收到 SIGTERM | 1.5 秒测试租约下，上传持续 1.8 秒仍在续租。另一轮上传无响应，3 秒测试超时后旧进程正常退出，新 Worker 同键重放。 |
| 远端接单后或回调入库后 SIGKILL | 自然过租后由原 Scheduler 恢复。接单回执丢失时重放原提交，已有回执时零重传。每次仅一份任务结果，另一 Worker 能完成下一单。 |
| 两 Worker，ACS CPU 和 GPU 分别丢失 | 只重派原绑定任务，拦截旧回调，另一台正常交付。另测 ACK CPU 再次确认丢失后停止，代理 404 不触发重投。 |
| 同一 FunASR 进程先失败再成功 | 真实解码拒绝损坏音频，模拟推理异常返回失败。后两单分别经签名回调、503 后补查和 ACK 成功。每单重复提交两次，各收到一个事件。 |

ACS 调度每轮用一次查询读取全部就绪实例的占用情况。双 Worker 竞争时由取得调度锁的副本先派发再协调 ACK。签名回调入库后无需等待本地声纹和业务结算即可复用 ACS 空位。回执和可编辑正文在同一事务内由一份 JSON 写入，各自保留。6,000 段用例核对原文、编辑、摘要和字节数。

FunASR 独立工作树提交 `1d1603a`，172 项 Python 测试通过。主工作树已有修改保留。新 Worker 向新旧 FunASR 发起回环 HTTP 请求，正常回调和补查交付均通过。用此前 181.764 秒录音的真实结果离线重编码，45 段、798 个逐 token 时间。事件从 32,833 字节降到 8,301 字节，减少 74.7%，Server 解析内容相同。该数值只反映本样本的 JSON 大小。

类型检查、Lint、构建和 1,600 项单元与契约测试通过。最终隔离回归 694 项通过、10 项条件跳过，其中 FunASR 工作流 42 项全部通过。5 万条历史和 3,000 条待派记录下，等待较久和短录音两条索引查询各取 128 行，本轮分别用时 0.155 和 0.152 毫秒。该数据只计本机 SQL 执行时间。

本轮使用真实隔离 PostgreSQL、Redis 和本机进程。云端控制面、模型推理及节点回收使用替身。SIGKILL 验证进程突然消失后的接力，未实际耗尽宿主内存。未部署共享环境，未测云端吞吐、费用、真实节点中断或整集群不可用。

基准为共享 test 的 `f69d11a`。计划更新 Worker、API 和 Admin。Scheduler、H5、数据库版本 39 和编排配置不变。CodeGraph 在当前工作树不可用，已从源码复查 Worker、Scheduler、API 回调和资产读取调用链。只读核对 Flutter `35228e6` 及 Apifox 主分支的处理入口、资产列表和详情，客户端契约无变化。

## ASR CPU 与 GPU 混合调度（2026-12-13，本地验收）

每轮扩容依次尝试 BestEffort GPU、Default GPU 和已配置的 ACS CPU。共享队列按实际空槽和预计完成时间派发，已就绪的 ACK CPU 可参与。取消且原实例已消失的任务及时收尾。确认丢失且仍有效的任务可重新选机一次。实例分别计算空闲时间。现有任务、分配、Outbox 和 Redis 唤醒逻辑继续使用，数据库仍为版本 39。

类型检查、Lint、构建和 1,600 项单元与契约测试通过。真实隔离 PostgreSQL 与 Redis 的全量复跑通过 685 项、条件跳过 10 项。两 Worker 的 HTTP 替身测试覆盖 CPU/GPU 同时接单、GPU 恢复后旧任务继续派发、取消后快速释放和旧回调隔离。额外验证五台混合实例独立回收，以及单连接池下派发仍可执行。首轮全量出现一次空闲 ACK CPU 派发等待超时，影响后续同文件用例。FunASR 单文件复跑和全量复跑均通过，首轮超时原因未能复现确认。

发布基准为共享 test 的 `f69d11a`。角色选择为 Worker 和 Admin。只读核对 Flutter `35228e6` 的资产详情和录音重试调用。CodeGraph CLI 在当前工作树不可用，已沿 API、任务调度、回调与结果读取入口核对源码。真实 ACS CPU 规格、配额和签名回调待云端验收。 [部署参数与行为](runbooks/funasr-compute.md#acs-cpu-与-gpu-按槽位派发)

## RAG 资产差分故障恢复（2026-12-11）

资产新构建只复用仍处于发布态的就绪分块。清理旧构建时，保留当前修订中已规划、等待重试且已写入的分块，继续清理过期修订中的独占点。用真实 PostgreSQL 在修复前复现了两种故障，修复后原样重跑通过。

2,000 次固定种子编辑通过。513 块样本局部修改并重排时只重新计算 1 块。Dedicated-01 的独立测试库通过 6 项 PostgreSQL、Redis、Zilliz 联合验收。用例覆盖 Redis 补投、旧任务迟到、清理异常后的撤销与重试、分块点集、最新修订和原文偏移。四块笔记改一块时复用三块，单独删除一块时没有重新计算向量。

验收命令为 `pnpm test:integration --rag-diff --milvus-cloud`。向量计算使用确定性测试模型。测试库与本轮容器已清理。CodeGraph CLI 在当前工作树不可用，调用链依据 Server 与 Flutter 源码核对。

早期回归中，类型检查、Lint、构建和 1,584 项单元与契约测试通过。完整集成有 659 项通过、10 项条件跳过，FunASR 两项、文档抽取一项在 ACK CPU 协调断言处失败。

超长 Markdown 标题的回归使用一个 3,000 字的标题。分块按数据库计数上限和模型输入上限中的较小值处理，超限时先移除附加的标题上下文。目录、正文分块和原文偏移保持一致。本次以已部署的 `eb5572c` 为发布基准，滚动 Worker。

## RAG 资产索引与搜索修复（2026-12-11，本地验收）

自动索引超限时，资产正文仍可完整保存，有旧索引时安排清理。混合索引跳过清洗后无内容的分块，保留其余分块的原文偏移。资产搜索接口保持检索相关性顺序，空结果省略标题查询。

单次资产构建只回传一次完整正文，其余检查读取修订、状态和必要的筛选字段。索引运行参数变化时，兼容的新修订沿用稳定点 ID。四块笔记仅调并发时复用四块，再改一节时复用三块，清理只删除被替换的旧点。

后端编译、类型检查、变更文件 Lint、1,555 项单元与契约测试通过。独立 PostgreSQL 和 Redis 集成通过 659 项、条件跳过 9 项，向量库及模型使用测试替身。只读核对 Flutter `20f61b7` 的「我的资产」页仍使用本地搜索。CodeGraph 在当前工作树不可用，调用链按源码核对。 [资产与搜索](content-assets.md)

## v0.3.0 基础定位 Markdown 报告（2026-12-11，本地验收）

只读确认测试后台模板 v2 已发布并启用。Worker 保留五段 Markdown 原文，同时从问答和报告生成[结构化资料与建议](acceptance/basic-positioning.md)。旧 JSON 报告继续可读，无新增迁移。已同步并回读 Apifox 的报告字段、示例与提交说明。

Node 26.11.0 下类型检查、Lint 和构建通过，单元与契约测试通过 1,513 项。隔离 PostgreSQL、Redis 和 BullMQ 集成通过 659 项、条件跳过 9 项，基础定位 4 项均通过。Agent 使用本地 HTTP 替身。未调用真实模型、修改线上模板、发布代码或进行 App 真机验收。

## v0.3.0 会员赠送和状态查询（2026-12-11，本地验收）

[会员兑换与状态查询](acceptance/recorder-membership-redemption.md)脱离计费开关和策略校验。状态接口只返回会员数据，不初始化积分。现有积分接口、消费准入和账务配置不变。Apifox 主分支已同步兑换条目，未发现状态查询条目。

Node 26.11.0、pnpm 10.15.1 下完成类型检查、Lint、构建。单元与契约测试通过 1,511 项，真实隔离 PostgreSQL 和 Redis 集成通过 658 项、条件跳过 9 项。无新增迁移，未修改测试环境。尚未做 App 真机验收。

## v0.3.0 基础定位整卷提交（2026-12-11，本地验收）

[当前联调契约](acceptance/basic-positioning.md)使用三条账号级接口。题库一次返回有业务 4 题、没业务 7 题和全部标题、说明、输入框示例。用户自选分支，答题中不保存草稿。0034 发布 v2 并迁移生效标记，测试发布候选通过 0035 锁定并移除空草稿表。旧版逐题方案已被本节替代。已核对 [App 源码](app-reference.md)及 Apifox 主分支。

类型检查、Lint、构建通过。单元与契约测试通过 1,472 项。隔离 PostgreSQL、Redis 集成测试通过 650 项，条件跳过 9 项，含题库响应逐字段比对、两条分支、重试及旧任务晚完成。迁移从 0031 到 0034，重复执行无新增迁移，业务外键为 0。仅使用本地 HTTP Agent 替身，尚未在已有用户数据的 0033 实例上验证升级，未部署。

## v0.3.0 基础定位逐题方案（2026-12-11，历史记录）

按[联调契约](acceptance/basic-positioning.md)新增 4 个账号级接口、题库版本、用户问卷和分析快照。分析任务复用 Outbox、ai 队列和后台模板，业务只读取已生效版本。旧工作区问卷保持独立。已核对 [App 登录与听写源码](app-reference.md)，未修改客户端。

Node 26.11.0 下 `pnpm typecheck`、`pnpm lint`、`pnpm build` 通过。初次沙箱测试无法监听回环端口，获准在本机复跑后单元与契约测试通过 1,478 项。补充改答逻辑时发现分支类型未收窄，修正后重新通过类型检查与构建。隔离 PostgreSQL 和 Redis 全量集成测试通过 650 项，按条件跳过 9 项。0031 升到 0033 后重复执行无新增迁移，业务 Schema 外键为 0。

两套问卷均使用本地 HTTP 替身验证，覆盖追问、并发写入、题库切换、重投、会话更新、模板版本冻结、非法引用与旧任务晚完成。真实提示词未写入，真实 Agent 和 App 尚未联调。未部署。

## 声纹录入与自动标名（2026-12-11，本地验收）

新增 6 个 App 接口和账号任务 `voiceprint.enroll`，沿用 Milvus 集合及 `0031` 模板状态，`0032` 新增人物名单、会员开关并扩展任务约束。已核对[客户端上传流程](app-reference.md)和[联调契约](acceptance/voiceprint-milvus.md)。

类型检查和 Lint 通过。单元与契约测试通过 1,463 项。隔离 PostgreSQL、Redis、Milvus 全量集成回归通过 650 项、按条件跳过 2 项。随后补测事务回滚、写入回执丢失、清理重试与跨模型撤销，声纹专项在真实 Milvus 和向量存储替身两种模式各通过 15 项。模型、OSS 和 FunASR 使用测试替身。未连接共享环境或执行部署。

## P07 音视频转写发言人改名（2026-12-09，本地验收）

录音与上传视频的详情分段提供稳定 ID、发言人序号和显示名称。使用资产 `etag` 和幂等键保存单段或同一发言人的全部分段，沿用现有 JSONB，隔离升级保持版本 25。Apifox 已回读详情及保存的请求和响应示例。 [接口契约](content-assets.md#保存发言人显示名称) · [App 核对](app-reference.md#音视频转写发言人改名2026-12-09)

类型检查、Lint 和构建通过。单元与契约测试通过 1,439 项。隔离 PostgreSQL 和 Redis 的集成测试通过 610 项、按条件跳过 9 项。FunASR 工作流使用本地 HTTP 替身，通过 14 项，覆盖上传视频改名、历史录音、未知发言人、批量覆盖、资产隔离、版本冲突和幂等重放。 [HTTP 集成用例](../tests/integration/funasr-workflow.test.ts)

## App 展示配置（2026-12-07，本地验收）

文件引用可作为独立 URL 字符串保存到任意名称的 JSON 字段，也可放在数组中。公开下载按当前配置的键和文件标识匹配，保留已有的字符串配置和五分钟 OSS 签名跳转。只读核对当前 App 源码未接入录音卡固件配置键。Apifox 配置列表说明已同步并回读。 [接口契约](contract-compatibility.md#app-展示配置2026-12-07)

类型检查、相关 Lint 和构建通过。隔离 PostgreSQL、Redis 集成测试 632 项通过、9 项跳过。文件回归验证了自定义字段、嵌套数组、域名变更、跨配置键隔离及移除引用后拒绝重新签名。 [HTTP 回归用例](../tests/integration/app-configs.test.ts)

2026-12-09 增加文件值和单条删除。管理端将文件上传到私有 OSS，配置值保存可匿名访问的固定 API 地址，请求时跳转到有效期五分钟的 OSS 签名地址。删除清除配置值并保留版本记录，允许安全重建同名键。只读核对 Flutter 登录页仍使用 `openAuthSupport` 读取构建配置。公开 `GET /api/v1/public/app-config` 沿用键值对象和 60 秒缓存。 [接口契约](contract-compatibility.md#app-展示配置2026-12-07)

隔离 PostgreSQL 和 Redis 已验证从 0025 升级到 0026、重放无待执行项和零物理外键。完整单元与契约测试 1,439 项通过，隔离集成 612 项通过、9 项跳过，包含 OSS 上传替身、上传失败回滚、单条删除、并发冲突及同名键重建。Chrome 使用构建后的后台与模拟 API 验证了文本、JSON、选文件、删除确认和取消。真实 OSS 公开读写仍待目标环境验证。 [集成用例](../tests/integration/app-configs.test.ts)

同日更新本机独立预览的 Admin 和 API，专用 PostgreSQL 从 0022 升级到 0026，原有配置行数一致。Chrome 使用已有预览账号验证选文件、创建临时文本配置、读取、删除和退出。测试桶启用了「阻止公共访问」，复用轮播图的私有 OSS 签名机制后，真实测试使用一像素 PNG 完成写入、匿名跳转、下载字节比对和删除后旧地址返回 404。测试对象已清理。Apifox 配置列表说明已同步并回读。 [本机管理页](http://127.0.0.1:3001/admin#app-configs) · [Apifox 配置列表](https://app.apifox.com/project/8965877/apis/api-545566493)

后台管理台「App 展示配置」初始为空。运营管理员和超级管理员可以随时增加自己的配置键、可选显示名称和任意 JSON 值。匿名 `GET /api/v1/app-config` 返回已保存的公开键和值，管理台沿用 CSRF、事务审计及乐观锁。现有 Flutter 客户端仍从本地读取联系方式。Apifox 已记录登录前调用方式和后台自定义键值示例。 [Apifox 接口](https://app.apifox.com/project/8965877/apis/api-545566493) · [接口契约](contract-compatibility.md#app-展示配置2026-12-07) · [App 源码核对](app-reference.md#app-展示配置2026-12-07)

Node 26.11.0 的类型检查、Lint 和生产构建通过。完整单元及契约测试 1,359 项通过，标准隔离 PostgreSQL/Redis 集成测试 572 项通过、8 项按条件跳过。真实依赖验证自定义键的新增、编辑、匿名读取、类型保留、并发冲突和 0021 数据升级。Chrome 配合管理 API 替身验证了从空列表连续创建不同配置、编辑和重名提示。本机预览另用真实 Admin 会话打开新版表单、填写草稿并检查匿名接口，验收结束时预览列表为空。 [接口集成用例](../tests/integration/app-configs.test.ts) · [迁移升级用例](../tests/integration/migration-upgrade.test.ts)

测试 ACK 已执行迁移 `0021`、`0022`。测试 RDS 中，应用共用账号 `huahuo_normal` 对 `app_configs` 具有 SELECT、INSERT、UPDATE 权限。独立检查发现同名平台管理账号 `huahuo_admin` 具有额外有效权限。发布验收分别核对迁移在表上授予的权限和实际登录账号的有效权限。 [首次发布与数据库验收](https://github.com/kyriswu/huahuo-server/actions/runs/47810182241)

## App 单设备登录与会话替换（2026-12-07，本地验收）

新手机验证登录后获得 200。旧安装的访问或刷新凭据收到 401，`WWW-Authenticate` 的 Bearer `reason` 为 `AUTH_SESSION_REPLACED`。历史多安装会话在下一次成功 App 登录时收敛。迁移 `0020` 只增加默认值为 false 的标志，已在隔离数据库从 0019 升级，重复执行零待处理。 [接口契约](contract-compatibility.md#app-单设备登录与会话替换2026-12-07) · [App 源码核对](app-reference.md#app-换机提示与登录设备标识2026-12-07)

真实隔离 PostgreSQL 和 Redis 验证了并发登录、旧缓存、凭据过期、同机重登、Web 隔离及替换后的拒绝原因，短信用传输替身。类型检查、Lint、构建通过，单元及契约 1,359 项通过，集成 564 项通过、8 项跳过。独立回环 Nginx 1.31.10 以项目的真实 Fastify 网关路由和身份服务替身验证了响应头透传。测试域名上的换机验收及 App 弹窗需在对应版本发布后进行。

## 三台设备规则（2026-12-07，前一版验收记录）

第四台 App 设备登录返回 HTTP 409。隔离 PostgreSQL 17.9 和 Redis 7.4.8 验证了满额时原设备继续使用、同机重登替换旧会话、普通退出释放名额、Web 独立计数，以及两个新设备同时争最后一个名额。已覆盖历史超额账号和重复会话，短信用测试传输替身。类型检查、lint 和 1,359 项单元及契约测试通过，隔离集成 564 项通过、8 项跳过。本次没有数据库迁移。 [该版本测试发布 PR](https://github.com/kyriswu/huahuo-server/pull/123)

## 链接识别的视频转写（2026-12-07，本地验收）

链接导入现已串通平台解析、Worker 的 C 音频提取、FunASR 回调及链接资产写入，客户端可用原导入任务 ID 查询正文和纲要。新增迁移 0019。用本地合成 MP4 和实际 ARM64 提取器验证过抖音短链入口，平台响应、OSS 和 FunASR 使用替身。[接口、来源支持范围与验收证据](acceptance/link-extraction.md)

## 视频上传转写（2026-12-07，本地验收）

上传完成后，用户可提交视频转写。资产通过 Worker 提取音轨并使用已有 FunASR 工作流写回全文与分段。新增 0018 迁移。本地已用隔离 PostgreSQL、Redis 和 ARM64 C 程序贯通，OSS 和 FunASR 使用替身。[接口与验收证据](acceptance/video-transcription.md)

## 文档解析 ACK CPU 算力（2026-12-02，本地候选）

测试环境的 FunASR 和 Docling 可以共用 `nodepool-cpu`。同一物理池共用伸缩锁和空闲起点，各服务分别探测就绪和分配执行名额。两类任务及其待确认结果全部清空后，默认持续空闲 300 秒归零。测试集群业务链路待部署后验收。 [按需算力手册](runbooks/document-parser-machine.md#ack-cpu-按任务申请和回收) · [Docling 部署清单](../deploy/k8s/docling-cpu.yaml)

共享池使用真实隔离 PostgreSQL 和 Redis、模拟 ACK 与模型接口，覆盖并发扩容、单侧模型未就绪、异步结果待确认、空闲窗口交叉到单和 Worker 重启。已演练从测试环境的 0014 升级到 0015，重复执行没有待迁移项。本地候选基于测试发布提交 `54eaae4`。全量单元及契约通过 1,294 项，完整集成通过 513 项，7 项可选 Milvus 验收跳过。调整共池文档用例的投递顺序后，重跑文档集成通过 30 项，跳过 1 项可选 Milvus 用例。

先前文档独立节点池候选的单元与契约测试通过 1,269 项。完整隔离集成通过 482 项、跳过 7 项，最终复跑文档、ASR 和管理后台集成通过 73 项、跳过 1 项。用例覆盖零节点、排队、扩容、预热、异步结果占用、回调恢复和缩容归零。PostgreSQL 与 Redis 为真实临时依赖，ACK 和 Docling 使用替身。Chrome 验证两块状态面板和移动布局。共池部署继续使用各自的 ClusterIP Service。

## ASR 算力状态（2026-12-02，本地验收）

「运行配置 → 处理节点」新增只读 ASR 状态。ACK CPU Worker 上报实际容量及队列状态，后台区分零节点待命、申请、服务启动、处理中、空闲回收和状态查询异常。现有文档解析节点继续支持配置和启停。内部 Admin 接口沿用管理员会话，公开 App 契约沿用当前资产和任务接口。 [状态说明](runbooks/funasr-compute.md#管理后台的-asr-状态) · [App 源码证据](app-reference.md#asr-管理状态只读核对2026-12-02)

类型检查、Lint 与构建通过。单元及契约测试通过 1,268 项，真实隔离 PostgreSQL／Redis 集成通过 481 项、跳过 7 项。集成用 ACK 和 FunASR 替身验证 Worker 上报、节点归零和管理员读取，并验证公开 API 角色隔离。Chrome 使用模拟接口验证待命、自动刷新、状态不可用、会话过期及 320 至 1,440 像素布局。真实 ACK 环境验收待发布后执行。

## test 合并录音卡分支（2026-12-02）

合并前的 test 已使用 0006–0008 存储飞书身份与 FunASR ACK 状态。合并后的 test 保留 0001–0008，依次追加 0009 录音卡绑定、0010 链接提取、0011 链接纲要、0012 首页轮播、0013 绑定码、0014 原文件元数据。以下历史验收中的录音卡分支编号 0006–0011 对应当前 0009–0014，SQL 内容相同。

已经按 liuyucheng 旧编号迁移的开发库与 test 从 0006 开始分叉。它应继续配合原分支使用；测试合并代码使用独立库。若须保留原库数据并切换到 test，应另行规划数据迁移。当前发布清单使用合并前的 test 提交作为隔离演练基线，实际发布前须复核目标账本与已部署版本。

Node 26.11.0 下通过类型检查、Lint、构建及 1,288 项单元和契约测试。隔离 PostgreSQL 和 Redis 集成测试通过 506 项，跳过 7 项。迁移演练从 test 的 0008 升至 0014，业务外键为零，重跑无待执行项。Chrome 在模拟管理员会话下打开首页轮播图，验证了导航选中、页面渲染与列表请求。

## 本地管理后台局域网访问（2026-11-30）

同一 Admin 进程在回环地址和指定的私有 IPv4 地址提供后台，登录和写入对两个来源做精确匹配。已在开发机分别验证两个入口的页面、管理员登录、会话和退出，并从独立容器网络访问局域网登录页。Chrome 已验证 HTTP 局域网下的轮播图新增。隔离 PostgreSQL、Redis 集成测试 494 项通过、7 项跳过。 [本机配置](runbooks/local-development.md#初始化与启动)

## 首页轮播图（2026-11-30，本地验收）

后台新增和编辑轮播图时可选择本地 JPEG、PNG 或 WebP，单张上限为 5 MiB。点击保存后，Admin 将图片写入配置的 OSS 桶，对象键为 `<配置前缀>/home-banners/<轮播图 ID>/<内容 SHA-256>.<扩展名>`。数据库沿用 `home_banners.img_url` 保存对象地址。后台列表直接展示完整缩略图，点击可在新标签页查看原图。手填的 HTTPS 图片使用原地址，上传到 OSS 的图片在后台和首页列表中都使用有效期一小时的签名链接。Admin 需要该目录的写权限，签名使用的 RAM 身份需要读权限。 旧实现见 `11b9fa180e:src/modules/home-banners/images.ts`。原 Apifox 条目已于 2026-12-16 移除。

本机 Admin 和 API 已更新，回环地址就绪检查通过，管理页面已加载选图控件，API 容器已验证本地签名。Chrome 通过模拟后台请求验证选图和替换，并在本机后台的实际 CSP 下，以模拟图片响应验证了签名图和手填外链的缩略图显示、打开原图及加载失败提示。真实隔离 PostgreSQL、Redis 集成使用 OSS 写入替身，覆盖图片字节、并发冲突和上传失败回滚。共 493 项集成测试通过、7 项跳过，1,235 项单元与契约测试通过。真实 OSS 写入仍待运营选图试用。 历史测试见 `11b9fa180e:tests/integration/home-banners.test.ts`。

管理后台「首页轮播图」支持运营管理员与超级管理员新增、替换图片 HTTPS 地址、调整排序和上下架。新建表单默认下架，排序值小的优先，同值时按固定 ID 升序展示。保存成功后，下一次首页列表请求读取已提交的数据。并发编辑同一版本会返回 409，写入与审计同事务完成。 [现行接口契约](contract-compatibility.md#首页轮播图2026-12-16)

追加 `0009_home_banners.sql`，新表初始为空，无存量回填。隔离 PostgreSQL、Redis 已验证从基线升级至 0009、重放无待执行项、上架列表索引、角色授权和零物理外键。集成测试 492 项通过、7 项跳过，含轮播图从后台写入到首页读取、并发冲突与鉴权的回归。Node 26.11.0 下类型检查、Lint、构建及 1,235 项单元与契约测试通过。Chrome 使用本地构建与模拟 API 验证了新增、换图、改排序、上下架。 [迁移](../migrations/0012_home_banners.sql) · 历史测试见 `11b9fa180e:tests/integration/home-banners.test.ts`。

## v0.2.0 录音卡（更新于 2026-12-01）

App 查询清单、申请录音上传凭证和录音入库都使用卡的 `deviceId`（SN）。后端将上传回执绑定到签发时的有效绑定，解绑重绑后拒绝旧回执。清单按登录账号和 SN 一次取回所有已入库录音，由 App 按原始录音键匹配。旧批量状态接口下架。录音入库支持上报毫秒时长，保存在原文件元信息中。 [接口与迁移](acceptance/recorder-v020.md)

新增按 SN 查询当前绑定状态的只读接口，供 App 在添加设备前判断是否继续连接蓝牙。录音卡按登录账号和 SN 认领，App 同次提交蓝牙绑定码。同账号可在多台手机间读回或更新，换账号前须由原账号解绑。迁移 0010 和相关行为已通过隔离集成测试。 [接口与验收记录](acceptance/recorder-v020.md)

v0.2.0 新增录音卡绑定、云端入库、手动生成与按阶段重试。设备绑定按登录账号生效，原音和正文沿用资产体系。 [接口与验收记录](acceptance/recorder-v020.md)

## 创作页链接导入（2026-11-27）

链接导入使用账号级持久任务。Worker 在完成事务中创建链接资产，关联生成的资产。查询返回资产当前标题和正文。视频转码服务待接入。 [验收记录](acceptance/link-extraction.md)

## P07 音频资产转写（2026-11-25，本地候选）

自动转写默认关闭。启用后，带唯一原始音频的无正文资产在创建事务中入队，状态置为 `processing`。Worker 按需申请共享算力并提交 `callback_url`。收到回调时，事件、正文与资产状态同事务保存。回调延迟或丢失时，到期从原实例领取并在保存后 ACK。无在途任务后回收算力。ACS 和固定 GPU 共用这一流程。

隔离 PostgreSQL 和 Redis 的集成测试通过 468 项、跳过 7 项。FunASR 使用 HTTP 替身，覆盖 202 前回调、验签和重复交付、正常零查询、超时后 Worker 重启并查询和 ACK、两条路径的固定算力空闲回收。追加迁移 `0002`，隔离升级重放无待执行项，业务 Schema 物理外键为零。Apifox 资产创建、列表、详情说明已同步并回读。真实跨集群 Server 回调仍待验证。 [回调与查询兜底](runbooks/funasr-compute.md#异步转写接口与长音频)

## 本机空库基线（2026-11-24）

将旧 `0001` 至 `0027` 的最终结构、角色权限和六张种子表合并为一个新 `0001`。旧迁移与专用升级用例留在 [历史提交](https://github.com/kyriswu/huahuo-server/tree/65e03b27afcbd97876db4c08ef01df754b9426dc/migrations)。现行用例继续覆盖完整性、通用增量升级、旧账本拒绝、零物理外键及正常业务。

两个隔离 PostgreSQL 17 实例的结构、索引、约束、触发器、权限和种子内容对比一致，预期生成时间除外。空库应用新基线后重跑无操作，四个运行角色通过只读验收。类型检查、Lint、构建和 1,151 项单元及契约测试通过。隔离 PostgreSQL／Redis 集成通过 459 项、跳过 7 项。当前候选关闭自动部署资格。 [初始基线](../migrations/0001_initial_schema.sql) · [本机基线切换](runbooks/local-development.md#本机基线切换)

## 本机验证与旧入口整理（2026-11-24，本地验收）

宿主开发统一使用 `pnpm dev:local <角色>`。它检查本机 PostgreSQL 和 Redis 地址并隔离终端继承的应用配置。`pnpm verify` 使用宿主工具链和临时依赖，并渲染本地与云端 Compose 示例校验拓扑。容器隔离诊断和专用 E2E 继续提供额外验收。 [本地开发](runbooks/local-development.md)

移除仅为 2026-11-05 同库切换编写的归档实验，保留当时的验收记录和现行迁移回归。资产详情复用加锁读取的资产行，回归确认只查询一次且保留完整正文。 [迁移记录](runbooks/rds-relations.md) · [详情回归](../tests/integration/content-asset-pagination.test.ts)

`pnpm verify` 完整通过。1,149 项单元及契约测试通过，509 项隔离 PostgreSQL／Redis 集成测试通过、7 项跳过，`0025` → `0027` 升级及重放通过。App `fe6a02c` 仅作源码参照，公开 HTTP 契约沿用当前定义。

## 原始音频附件（2026-11-24，本地验收）

音频资产复用 `content_asset_resource_refs`，创建接口的 Schema 明确上传完成后的 `resourceId` 和 `usage: "original"`。HTTP 回归验证资产创建、实际关联行、详情回读、转写后保留附件、签名播放和跨账号拒绝。类型检查、Lint、构建、1,149 项单元及契约测试通过，隔离 PostgreSQL／Redis 集成通过 509 项、跳过 7 项，OSS 上传使用本地替身。 [资产契约](content-assets.md#原始音频附件) · [集成测试](../tests/integration/content-asset-images.test.ts)

Apifox 已回读确认创建和详情的 M4A 示例使用同一个 `resourceId`，播放文档说明该 ID 的来源，并补齐响应中的 `sizeBytes`。 [创建](https://app.apifox.com/project/8965877/apis/api-539018651) · [详情](https://app.apifox.com/project/8965877/apis/api-539018659) · [播放](https://app.apifox.com/project/8965877/apis/api-539018520)

## 资产内容状态（2026-11-24，本地验收）

资产列表和详情返回服务端维护的 `contentStatus`，取值为 `draft`、`processing`、`ready` 和 `failed`。空白原文为草稿，保存非空原文或导入文本后内容就绪，元数据编辑保留当前状态。音频转写和链接读取尚未接入资产状态写回。标签接口保留已有的内容可读性值，索引仍读取已就绪的原文。 [状态定义](content-assets.md#资产内容状态) · [App 源码参照](app-reference.md)

`0027` 复用 `content_assets.processing_status`，把旧 `needs-processing` 转换为 `draft`，保留 `ready` 及原默认值。共享环境迁移前需要暂停并排空旧资产写入方。该阶段累计清单保留 `0026` 的 Milvus 元数据刷新。 [历史迁移](https://github.com/kyriswu/huahuo-server/blob/65e03b27afcbd97876db4c08ef01df754b9426dc/migrations/0027_content_asset_status.sql) · [历史发布清单](https://github.com/kyriswu/huahuo-server/blob/65e03b27afcbd97876db4c08ef01df754b9426dc/scripts/release/plan.json)

类型检查、Lint、构建和 1,149 项单元及契约测试通过。隔离 PostgreSQL／Redis 通过 508 项集成测试，跳过 7 项。HTTP 回归覆盖四种状态的列表及详情序列化、手动正文编辑、文本导入、幂等重放和标签接口兼容。真实 PostgreSQL 的 `0025` → `0027` 演练应用了 `0026`、`0027`，重跑没有待执行迁移，业务表物理外键为零。 [HTTP 回归](../tests/integration/content-asset-pagination.test.ts) · [带数据迁移回归](https://github.com/kyriswu/huahuo-server/blob/65e03b27afcbd97876db4c08ef01df754b9426dc/tests/integration/current-note-migration.test.ts)

Apifox「花火AI」主分支已同步并回读两个现有查询条目的响应字段、四个状态的中文说明和成功示例。代码停在独立工作区的本地验收点。 [资产列表](https://app.apifox.com/project/8965877/apis/api-539018656) · [资产详情](https://app.apifox.com/project/8965877/apis/api-539018659)

## 资产分类统一（2026-11-24，本地验收）

创建、列表、详情和搜索共用五个 `assetKind` 值。新增迁移 `0026` 扩展 PostgreSQL 的 `asset_kind`，转换原分类为 `creative` 且来源标记为 `link` 的旧链接。Milvus 沿用 `asset_kind`，既有链接通过 Worker 部分更新同步分类和值，新建索引直接读取已保存的分类。共享目标的迁移和刷新留在单独维护窗口。 [资产契约](contract-compatibility.md#p06-个人资产文件夹检索与图谱) · [索引同步](runbooks/milvus.md#0026-链接资产分类同步)

全局枚举由 `src/contracts/asset-kind.ts` 定义，API Schema、搜索和索引元数据共用。PostgreSQL 在 `content_assets.asset_kind` 上使用 `CHECK`，隔离测试核对最新约束的允许值和代码枚举。 [新增分类方式](content-assets.md#资产分类)

类型检查、Lint、1,223 项单元与契约测试通过。隔离 PostgreSQL 和 Redis 的 506 项集成测试复跑通过、跳过 7 项，涵盖 `0025` 升级到 `0026` 并确认重跑无新增迁移。首次有一条文档恢复测试使用 Worker 数据库角色执行 Scheduler 操作时遇到权限错误。另用隔离 Milvus 2.6.26 验证历史链接刷新后能按 `link` 召回，期间沿用既有向量及分块 ID，任务重复提交只登记一次。模型使用确定性替身。App `fe6a02c` 为只读参照，当前资产页使用本地数据。 [列表和详情回归](../tests/integration/content-asset-pagination.test.ts) · [分类检索回归](../tests/integration/knowledge-base.test.ts)

Apifox「花火AI」主分支的四个现有条目已同步并回读。`/api/v1/kb/content-assets/query`、`/api/v1/rag/query` 和 `/api/v1/kb/documents/query` 没有对应现有条目。 [资产列表](https://app.apifox.com/project/8965877/apis/api-539018656) · [资产详情](https://app.apifox.com/project/8965877/apis/api-539018659) · [创建](https://app.apifox.com/project/8965877/apis/api-539018651) · [搜索](https://app.apifox.com/project/8965877/apis/api-539018654)

## 飞书测试验证码（2026-11-24，本地验收）

开发和测试 API 配置 `SMS_FEISHU_WEBHOOK_URL` 后，将验证码投递到飞书群。任意符合现有格式的手机号均可使用，群消息显示脱敏手机号。正式环境继续使用阿里云。复用现有验证码表、限流、有效期和幂等规则，飞书和短信票据分别校验。Webhook 工具支持五种消息。 [配置和用法](runbooks/sms.md#飞书测试验证码)

类型检查、Lint、构建和 1,218 项单元及契约测试通过。隔离 PostgreSQL／Redis 的 500 项集成测试通过，跳过 7 项，飞书和阿里云均使用传输替身。本机开发配置已验证由 Compose 注入 API。Apifox 已回读确认 `providerMode` 枚举，Flutter `fe6a02c` 为只读参照。本次停在本地验收。

## 文件夹列表查询合并（2026-11-21，本地验收）

`GET /api/v1/folders` 按账号直接读取 `asset_folders`，在同一条业务查询中读取账号的 `contentCursor`。N 个文件夹的列表读取从 `1 + 2N` 条 SQL 降为 1 条，鉴权仍在原事务内执行。隔离 PostgreSQL 的 HTTP 回归覆盖查询次数、跨账号隔离、根目录和子目录排序、软删除状态、ETag 和大整数游标。账号游标缺失时返回字符串 `"0"`。 [实现](../src/modules/content-assets/service.ts) · [回归](../tests/integration/content-assets.test.ts)

类型检查、Lint、构建和 1,199 项单元与契约测试通过。隔离 PostgreSQL／Redis 集成测试通过 500 项、跳过 7 项。本次以 App 提交 `fe6a02c` 为只读参照，未找到该列表入口的直接调用。

## AI 提示词自定义变量（2026-11-20，本地验收）

Admin 编辑器自动识别 `{{变量名}}` 并行内高亮，同名变量同色。「变量用法与 API 传参」提供匹配规则和请求示例。资产纲要与编辑器润色的生成接口都接收可选的顶层 `variables` 对象。系统变量优先，未传值的占位符移除，模板未引用的字段忽略。 [使用说明](runbooks/ai-templates.md)

类型检查、Lint、构建、1,199 项单元与契约测试通过。真实隔离 PostgreSQL 和 Redis 集成测试通过 499 项、跳过 7 项，Agent 使用本机 HTTP 替身。Chrome 使用 Admin 响应样本验证桌面和窄屏页面提示，以及输入、换行和滚动时的行内高亮。App 源码已只读核对。Apifox「花火AI」主分支原生成接口条目 `539018655` 已同步并回读确认请求定义、示例和 JSON／SSE 响应。代码停在本地验收。

## 资产搜索测试部署（2026-11-20）

北京时间 00:08:57，测试环境完成 `40410bf` 的五阶段维护。迁移 0024 和 0025 已登记，旧目录关系表已退役，业务表物理外键为零。四个角色健康且当前镜像与记录一致，旧角色正常退出。 [业务 PR](https://github.com/kyriswu/huahuo-server/pull/53) · [test CI](https://github.com/kyriswu/huahuo-server/actions/runs/44561369830)

## 播放链接返回资源字节数（2026-11-19，本地验收）

`GET /api/v1/media/resources/{resourceId}/playback` 的 `data.sizeBytes` 为必填正整数。正式资源读取 PostgreSQL 的 `resources.size_bytes`，有效的已完成临时上传读取完成时验过的对象字节数。HTTP 集成用例以同一文件验证认领前后均返回 13 字节。类型检查、Lint、构建、1199 项单元及契约测试、491 项集成测试通过，集成测试跳过 7 项。存储用例使用隔离的真实 PostgreSQL 和 Redis 以及本地 OSS 测试替身。参见 [App 源码核对](app-reference.md#播放链接字节数契约核对2026-11-19)。


## 资产单文件夹归类（2026-11-19，本地验收）

资产使用可空的 `content_assets.folder_id`。列表、详情、创建、编辑、批量移动和搜索使用该字段。文件夹软删时保留存储位置，列表和详情返回空，按该文件夹搜索无结果。恢复时重新显示原位置，软删期间主动移动或清空的资产采用新位置。文件夹归属继续在事务内校验，普通组合索引按文件夹、账号、状态和更新时间组织。API 继续使用 `folderId`。 [资产契约](contract-compatibility.md)

迁移 `0024` 在锁内盘点多重归类、孤立关系和跨账号关系。存在异常就返回分类计数并停止。回填后核对新旧位置逐项一致，再退役旧表。隔离真实 PostgreSQL 从 0023 升至 0024，重跑无待执行迁移。带数据用例覆盖有效目录、软删目录和未归类，另外验证四种无效旧关系会拒绝变更。业务 schema 物理外键为零。 [历史增量迁移](https://github.com/kyriswu/huahuo-server/blob/65e03b27afcbd97876db4c08ef01df754b9426dc/migrations/0024_content_asset_folder_id.sql)

类型检查、Lint、构建、1,199 项单元和契约测试、504 项隔离 PostgreSQL／Redis／Milvus 集成测试通过，模型和 OSS 使用替身。首轮沙箱限制回环监听，且 Colima 无法挂载原临时路径。切换到可挂载的独立副本后通过。只读确认 App 提交 `fe6a02c` 的自由创作仍通过本地 store 保存，相关 Server API 形状保持一致。

本次停在本地验收。共享库的真实旧关联数量和迁移耗时待确认。旧服务仍依赖关联表，发布清单的数据库兼容项为 false，实际切换需要先排空旧进程。

## 自由创作按账号归属（2026-11-19，本地候选）

用 CodeGraph 追踪资产保存与图片认领、Task/Outbox 到 Milvus、全文回读和 AI 运行。使用无工作区的登录账号验证创作和查询，并检查跨账号隔离。资产标签用于归类和搜索，「我的标签」由 App 本机记录。编辑器润色沿用一次 SSE 生成，内容、建议及理由由后台发布的提示词组织。 [当前契约](contract-compatibility.md) · [AI 模板](runbooks/ai-templates.md)

隔离演练从 0022 升到 0023，复跑无待迁移项。含数据的迁移用例验证正文、图片引用、目录、标签、AI 运行和待索引任务。只读核对 App 提交 `fe6a02c` 的本地创作和通用上传。OSS 与 AI 使用测试替身，PostgreSQL、Redis 和 Milvus 使用临时实例。 [迁移用例](https://github.com/kyriswu/huahuo-server/blob/65e03b27afcbd97876db4c08ef01df754b9426dc/tests/integration/current-note-migration.test.ts) · [索引验证](../tests/integration/knowledge-base.test.ts)

类型检查、Lint、构建、1199 项单元与契约测试和 499 项隔离集成测试通过。业务 schema 物理外键为零。本次交付停在本地验收。

## Milvus 无正文检索（2026-11-19，测试发布验收）

Server 提供独立的无正文资产和文档集合，支持稀疏关键词与 RRF 混合召回。默认候选关闭外部重排，正文按最终候选批量读取并按排名补齐失效片段。0022 在隔离 PostgreSQL 升级验证通过，复跑无待应用迁移。测试环境只读核对两套旧集合均为零点，已发布构建与待索引任务均为零，已确认 Jieba 可用。切换和退役继续走现有审核、CI 与维护门禁。 [候选与验收](runbooks/milvus-textless-search.md)

隔离测试通过 1199 项单元与契约、498 项 PostgreSQL、Redis、Milvus 集成测试。304 个分块、并发 4、Top K 为 3 的合成语料对照里，两个模式的 Recall@3 均为 100%。以每轮 400 次请求核算吞吐，预热的 `keyword` 为 146.9 → 209.6 QPS，`hybrid` 为 120.4 → 171.2 QPS。未命中查询缓存时分别为 138.8 → 161.7 和 114.0 → 151.7 QPS。实验使用合成 embedding。 [验收方法](runbooks/milvus-textless-search.md)

北京时间 17:42:24 完成五阶段维护。测试业务 SHA 为 `21dcb906`，控制 SHA 为 `a001e606`。首次预检因 migrate 容器未提供搜索配置被阻断，四运行角色和共享库当时仍在旧版。修正脚本后重新经过 PR、CI 和发布门禁。0022 校验和匹配，物理外键为零，四角色健康且排空无强退。实际测试 Milvus 的 `keyword` 和 `hybrid` 都通过冒烟，样本点已删除。 [控制 PR #47](https://github.com/kyriswu/huahuo-server/pull/47) · [业务 PR #48](https://github.com/kyriswu/huahuo-server/pull/48) · [预检修复 #49](https://github.com/kyriswu/huahuo-server/pull/49) · [test CI](https://github.com/kyriswu/huahuo-server/actions/runs/44497941984)

17:43:59 退役两套零点旧集合，回读确认旧名已消失，两套新集合的 ID 与冒烟记录一致，字段无 `text`。测试环境使用 RRF，外部 rerank 关闭并保留配置入口。健康端点返回 200。App 保持在 `fe6a02c`。

## 资产术语与通用搜索模式（2026-11-19，测试环境）

资产主模型使用 `ContentAsset`，原文件使用 `Resource`。本轮补齐 API 说明、业务代码、索引列、快照、配置和监控说明。搜索中间层使用 `hybrid` 和 `keyword`，业务来源绑定各自的 PostgreSQL 表和 Milvus 集合。资产写入继续使用现有保存与导入入口。 [术语与映射](content-assets.md)

以测试候选基准 `4b5dc0f` 演练 0020 → 0021，迁移复跑无待执行项。业务 schema 的物理外键为零。类型、Lint、构建和 1196 项单元与契约测试通过。隔离 PostgreSQL、Redis、Milvus 的 494 项集成测试通过，涵盖快照和索引原地更名、点 ID 的复用及查询回读，模型和解析调用使用替身。App 在 `fe6a02c` 只读核对。

首轮演练发现 PostgreSQL 索引属性仍保留早期字段名，已通过原地更名修正。首轮集成的任务样本缺少 `trace_id`，Milvus 测试用了另一种协议的参数名，修正后完整复跑通过。

2026-11-19 16:35:36（北京时间）完成五阶段测试维护。业务提交为 `3f751ac`，`main` 控制提交为 `d606c2b`。共享库 0021 校验和匹配，物理外键为零。四角色健康，旧角色均在排空预算内退出。Milvus 原地改名并保留集合 ID，`hybrid` 和 `keyword` 均命中合成索引点，回读确认样本已清理。验证使用真实测试集合和合成向量。 [业务 PR](https://github.com/kyriswu/huahuo-server/pull/45) · [控制 PR](https://github.com/kyriswu/huahuo-server/pull/46) · [test CI](https://github.com/kyriswu/huahuo-server/actions/runs/44486425350) · [main CI](https://github.com/kyriswu/huahuo-server/actions/runs/44487996536)

## 0020 初次资产命名验收（2026-11-19）

Server 资产主表及关联、接口字段、路由、AI 纲要、索引任务和后台文案统一使用 ContentAsset 与「资产」。增量迁移 0020 原地改名，并退役旧文件夹级联恢复标记。原文件使用 Resource。 [当前契约](contract-compatibility.md)

类型检查、Lint 和构建通过。隔离 PostgreSQL/Redis 从 13 升到 20，重跑无待执行迁移，业务表外键数为零。486 项集成测试通过，4 项真实 Milvus 用例跳过。首轮发现的三处测试样本命名差异已修正，复验通过。App 为只读参照。物理 Milvus 集合沿用现有地址，共享开发和测试环境留在本地演练后的验收点。

## 笔记归属与组织关系（2026-11-19，本地验收）

笔记按账号归属，工作区可见范围与文件夹位置由关系表表达。删除文件夹后，笔记正文、附件、标签和可搜索性按原状态保留。迁移 `0019` 保留既有笔记和历史恢复标记。App 源码作为只读参照。 [兼容契约](contract-compatibility.md) · [App 参照](app-reference.md)

类型检查、Lint 和构建通过。1195 项单元与契约测试和 486 项隔离 PostgreSQL/Redis 集成测试通过，4 项真实 Milvus 测试跳过。迁移演练从 13 升至 19，重跑无待执行迁移，业务表物理外键为零。演练覆盖跨账号隔离、旧笔记和附件引用、文件夹删除后搜索及历史恢复。全量复跑前修正了任务领取时机、审计顺序和管理员测试样本清理。迁移在隔离库执行。

## Redis Bearer 鉴权缓存（2026-11-19，测试环境已发布）

现有及新增环境的 Nginx 沿用原生 `auth_request`。Server 验签后查询 Redis，缓存最长 15 秒。0018 提供提交后的账号与会话状态失效通知。1,195 项单元/契约、484 项隔离集成通过。测试环境 `740fb8b` 发布五阶段通过。[验收记录](acceptance/bearer-auth-cache.md)

## PostgreSQL底层写入优化（2026-11-18，本地候选，未发布）

按用户要求控制范围：0016仅禁用每小时写摘要的默认maintenance占位任务，保留历史与调度；周期补投复用同条Outbox/jobId，终态Redis job可重入，避免Worker未消费时反复加行；disabled标签不建自动必败任务，显式提取503；KB每256 chunk批量查复用/插入，ordinal查找改Map，未扩展搜索业务。类型/Lint/构建、1,194单元/契约、483真实隔离PG/Redis/Milvus全部通过；schema12→16、重复迁移为空、四角色及零外键验收通过。没有设置历史保留期、删除现有数据或扩展新组件，既有发布兼容阻断保留；未提交/部署/写共享库。见[优化验收与边界](acceptance/pg-row-growth-optimization-20261118.md)。

## PostgreSQL记录增长审查（2026-11-18，只读）

只读聚合现有共享开发/测试库（schema12）并核对各组件写入：public61表、活行估计1,936、约3.63MiB；当前任务205，其中201为每小时maintenance。确认无统一PG历史回收，重点风险为未消费补投、解析续跑、KB历史chunk及幂等大响应；记录数量与UPDATE死版本分开。具体行数、增长模型和优先顺序见[审查记录](acceptance/pg-row-growth-20261118.md)。没有删除数据、修改配置/应用/迁移或部署；未自行确定保留期限。

## 搜索功能保留，业务细节待定（2026-11-17，本地候选）

用户明确搜索功能确定需要，现有实现保留；业务范围、交互、接口及具体策略尚未定。查询Service/入口、技术配置、指标及测试保持现有实现；不把当前实现当成既定产品需求，不继续扩展功能或接线App/Agent。此前历史债务清理和正确性修复保留。见[需求边界](runbooks/search-status.md)及[本期验收](acceptance/debt-cleanup-20261117.md)。未修改共享库或部署。

## 历史债务清理（2026-11-17，本地候选，未发布）

按用户明确授权移除历史实现、旧字段别名、占位入口及混合版本兼容；修复文件夹恢复、幂等身份、任务重试和全来源检索。新增 0013–0015，既有 0001–0012 未修改；本期各兼容声明 false，自动发布阻断。最终类型/Lint/构建、1,188 单元/契约及 475 真实隔离 PG/Redis/Milvus 测试通过，schema 12→15 与重复迁移、零外键验收通过。首次图片更新锁回归已修并保留失败事实，UI 浏览器预览不可用。完整验证及已知边界见[清理验收](acceptance/debt-cleanup-20261117.md)。以下均为各自时间点的历史记录，以本项及具体最新验收为准。

## 测试发布完成（2026-11-17 14:50）

全仓业务候选经 PR #26 合入 test，实际部署 5af896d，main 控制为 owner 合并 #25 的 64e2a46，两份准确 push CI 均成功。首次不兼容维护在仓库外独立执行，先停全部旧写入方再应用 0004–0011；五阶段 5/5、四角色健康、无强退，schema 11/零物理外键。1163 单元/契约与462隔离集成通过，资源用户归属、无内容去重、引用归零自动硬删及当前 Note 已部署；普通发布入口未增加放行或永久兼容逻辑。

公开 ready、匿名401、无效回调404已复核，实际镜像/快照与成功记录一致。真实 OSS 上传/解析/模型未联调，Bucket CORS/残片生命周期仍待后续运维配置。本机共享库旧四角色已停，不能用旧镜像在新 schema 重启；Redis/独立入口/Agent 未操作。本记录不代表重建本机开发布局。见[实际发布与边界](acceptance/test-release-20261117.md)。

## 配置整理与移除部署级解析调用开关（2026-11-17，本地完成）

实际ENV与七份根级/规格模板统一分组，删除过时tokenizer、双向鉴权空标题、历史验收和重复注释。用户明确要求配置好节点就直接调用，已完整删除PROCESSING_NODES_ENABLED及config.enabled、Admin状态/列表字段和UI分支；按实际配置选择节点，连接不可达显示unreachable，保留调用期限、租约、取消和未知结果恢复。云启停权限仍独立，不为此扩展实际云操作。

纯整理保留所有值；删除旧开关后逐键/Compose脱敏比对其他值不变。1163项unit/contract、458项隔离PG/Redis通过（4项Milvus跳过），类型/Lint/构建/Compose/diff通过。无本项新SQL/依赖/密钥，旧键停用已记录在候选清单，未更新实际环境、启动节点、发布或重启。见[验收及测试边界](acceptance/node-call-configuration.md)。

## 清除双向服务 Secret Key 配置（2026-11-17，本地完成）

生产代码与Compose已不读取服务间Key，本轮从.env、.env.compose.local及两份规格ENV模板删除双向废弃项；同步删除已废弃的agent-jwt接入手册，修正当前文档仍要求JWT+ServiceKey的旧说明。保留外部用户认证与第三方服务自身密钥。内部路由仍通过统一策略区分入口，同一业务共用Service；RAG公开/内部共用同一个RagQueryService实例和query路由工厂。

42项配置/网关/内部策略/生产注册契约测试通过；脱敏检查全部运行ENV及模板无旧键、Compose展开没有角色收到旧键、diff检查通过。无新代码分支/依赖/迁移，未改Agent仓库、重启或发布。

## 用户资源与当前 Note 收敛（2026-11-17，本地完成，待发布）

按用户最终定义，resources 仅归用户，移除工作区、重复上传 ID、解析状态和软删除时间；不做内容去重，删除候选 MD5 字段/索引和客户端哈希要求，sha256 可空备用。每次独立上传生成新 UUID，多个业务显式使用同一 resourceId 可跨自己的工作区，空间只计一次。引用关系与 reference_count 同事务增减；最后一个引用解除时自动提交现有 storage.delete 任务，Worker 删 OSS 后硬删资源并释放空间，失败按原任务重试，完成回执避免重放多扣。请求重试依赖轻量元数据幂等，不读取文件。临时阶段继续仅 Redis、首次起 24 小时、不计空间、不加临时额度限制，业务成功后清 Redis。保留已有查询索引，不新增清理组件或缓存。

Note 改为 note_parts 当前值，每部分一行；修订字段只用于并发/异步防旧写，不留正文历史和历史图片 pin。移除历史 part query/basePartRevisionId，If-Match 仍强制。新增 0009–0011，不改冻结 SQL；孤立/跨用户引用在迁移前拒绝，旧写入须排空，兼容项维持 false。

最终规则的全仓类型/Lint/构建、1163 项单元/契约及 461 项真实隔离 PG/Redis/Milvus 集成通过（无跳过），另有 111 项定向复测；schema 3→11、重复迁移为空、四角色及零物理外键通过，OSS 为本地替身。前一轮 MD5 草案数量仅作历史证据。用户要求等待另一个窗口，本轮不固定候选或提交/触发发布；未执行共享库迁移、服务重启或部署。见[完整证据与边界](acceptance/user-resources-and-current-notes.md)。此前上传解耦记录为历史轮次，当前资源归属/引用/正文契约以上述为准。

## Server 内部 HTTP 协定与通用客户端（2026-11-17，本地完成，未部署）

内部API由单入口注册到/internal/v1，业务继续分模块，统一显式鉴别策略、no-store和公开OpenAPI隐藏；漏配策略启动失败。RAG公开/内部共用Schema/handler/运行配置；gateway会话刷新/注销在请求校验后执行，回调能力在读取大响应前授权。解析回调迁入内部前缀，生成URL与trace识别同步，删除旧公开路径；Agent当前RAG/gateway路径保持。当前无Server主动调用Agent业务，不预建空壳客户端。

手写出站HTTP共用ServiceHttpClient，复用原生连接池，统一trace、deadline/取消、拒绝重定向、受限JSON和响应释放；业务provider保留各自协议、凭据、状态码与重试，解析unknown不自动重发。1168项单元/契约、456项隔离PG/Redis通过（4项Milvus跳过），类型/Lint/构建通过；首次并行上传fixture和2项时序失败已留证后复验。无本项SQL/ENV/依赖变更，不改其他Agent项目或App、不联网调用真实云、未提交/发布/重启。见[轻量协定](runbooks/internal-services.md)及[验收边界](acceptance/internal-services.md)。

## 通用上传、业务认领与用户空间汇总（2026-11-17，本地完成，未部署）

上传阶段仅 Redis 保存 24 小时临时回执、幂等关系和到期索引，不维护用户临时空间计数、不判断剩余额度，也不增加异常上传限流或临时文件数量/总量限制；文件大小保留为校验元数据。Server 控制 OSS 单片上传的初始化/完成/取消，文件不经 Server；上传 ID、resourceId 与 OSS Key 使用同一 UUID。业务 API 首次使用时才在同一事务校验正式额度、登记资源、正式占用和引用，提交成功后清 Redis；清理失败不影响正式用量或空间判定。到期清理只核对统一资源表，不遍历业务表，保留崩溃/重试下的误删保护。移除上传的场景/时长/数字分身入参及旧 PG 上传流程，临时预览不触发业务。

users 增加 used/reserved 两个非负字节计数，正式认领使用用户行条件更新完成额度判断和 used 增量，不再逐次 SUM 明细。既有 PostgreSQL reserved 基础逻辑与临时上传无关，本次保留；认领、既有容量预留及正式删除均事务维护计数，幂等重试不重复增减。明细与普通索引保留用于细分统计和对账，未扩展权益/扣费政策或新增汇总任务。新增 0007/0008，不改冻结迁移；现有占用一次初始化且失败整笔回滚。

最终 typecheck、lint、build、diff 检查通过；1142 项单元/契约、451 项真实隔离 PG/Redis/Milvus 通过且无跳过，schema 3→8、重复迁移为空、四角色及零物理外键验收通过。之前失败的测试替身/fixture 与一次测试凭据公网读取已如实留证，后者已加默认禁止网络的 guard；真实 OSS 联调与千万行压测未完成。App 仅读，不修改共享数据库、运行服务或部署；兼容项保持 false，目标迁移准备另行评估。见[完整证据、迁移边界及 Redis 故障限制](acceptance/generic-uploads.md)。

## 全仓回归完成（2026-11-17，历史轮次；上传已由上项替代）

当前工作区类型、Lint、Server/Admin构建、本机/云模板Compose解析及diff检查通过；1109项单元/契约、397项真实隔离PG/Redis/Milvus全部通过、无跳过。版本3→6应用0004/0005/0006、重复迁移为空、四角色断言与零物理外键验收通过。前次OSS测试类型和Scheduler发布断言权限阻塞已解除。本轮首次构建/测试并行造成4项dist依赖加载失败，调整为先构建后全量复测通过，失败日志保留。没有修改业务代码、提交、重启或部署；候选兼容项仍为false，发布前准备另行按现有流程落实。详见[完整结果与边界](acceptance/full-check-20261117.md)。

只读审查另发现已完成上传在签名到期前物理删除后，旧PUT链接可能重新写入而留下无主对象；开启Bucket版本控制时，未完成上传的不带版本删除也可能只建立删除标记。两项均与测试通过分开记录，未调用真实OSS或扩展回收业务；具体证据、适用条件和下一步见上述验收。

## OSS 客户端直传直读与旧检查清理（2026-11-17，本地实现）

客户端文件上传/下载、图片与播放统一直接访问OSS；上传完成只HEAD元信息确认，删除Server对象代理、播放令牌及storage.inspect后台任务。移除SHA入参、MIME/DOCX/音频时长本地解析和file-type/music-metadata依赖；自产artifact写入边流写边hash，不再二次读取。新资源SHA为空、时长明确为客户端声明。图片UUID按已配置bucket/对象key与归属校验，过期链接保存/OCR往返继续工作；版本化OSS来源URL与下载/删除按真实版本匹配。

本地.env已设OSS驱动，新增可选公网签名endpoint；现有凭据保留。新增0006及配置/数据库只读验收文件，仅在临时库演练：基线0003→0006及四角色验收通过，1109项单元/契约、393项隔离PG/Redis通过（4项Milvus跳过），typecheck/lint/build通过。失败的权限验收SQL、旧local fixture和并行build测试顺序均已修正/重测，不扩大运行角色权限。未提交、推送、发布、重启或修改共享数据库/OSS；目标迁移与真实OSS联调未执行。见[完整证据与边界](acceptance/oss-direct-access.md)。

## 后台状态 SSE 背压与闲置监控恢复（2026-11-17，待发布）

状态 SSE 在缓冲满时暂停读取、序列化及心跳，恢复后只读最新快照；1 MiB 待发送限制、30秒 drain 超时，关闭及错误路径完整清理。闲置监控首连/首订阅失败后释放实例，复用现有30秒扫描重建；并发启动共享结果，关闭不复活。105项定向单元/生命周期、31项真实隔离Redis及Lint/构建通过。最终全仓类型检查与完整集成入口分别被并行OSS测试类型、发布断言权限问题阻塞，未改正式门禁。无本项SQL/ENV/依赖或新增轮询，未发布、重启或调用真实云；见[验收与边界](acceptance/state-stream-idle-monitor.md)。

## 会话鉴权活跃记录限频（2026-11-17，待发布）

普通鉴权每次实时读取账号与会话有效性；last_seen_at最多每60秒更新，行锁忙时跳过本次活动记录。复用单条SQL，保留业务FOR SHARE和注销/刷新逻辑，无新增缓存、表、配置或后台任务。新增14项专项与身份/用户/资产回归共73项真实PG/Redis、53项单元/契约及全仓类型/Lint/构建通过。撤销提交后的新鉴权拒绝，提交前已开始的快照读取可能通过，明确在途边界；未做线上性能压测。未部署或重启，见[验收](acceptance/session-activity.md)。

## 笔记列表20条分页与摘要（2026-11-17，待发布）

按用户确认固定20条，使用更新时间/ID游标续页，保留PG微秒、严格校验工作区与格式；列表一次批量查询元信息和有界raw前缀，preview最多200字，不返回parts/resourceRefs或签发图片链接，详情全文保持。42项真实隔离PG/Redis及11项接口契约、全仓类型/Lint/构建通过。实时列表的并发编辑通过刷新首屏可见，不新增跨请求快照。App当前本地SQLite首页未接远程笔记列表；API字段改变如实标记compatibility.api=false，无新SQL/配置/组件/回填，未部署或重启。见[验收与边界](acceptance/note-pagination.md)。

## Scheduler运行时配置修复（2026-11-17，待发布）

每轮过期清理/恢复/派单复用一份运行配置快照，后台新执行次数与投递退避从下一轮生效；配置无效时不执行该轮，恢复后无需重启。全部11处任务INSERT直接保存次数上限，Outbox补投不再改写旧任务；Admin手动节点启动补接相同配置机制，人工retry规则不变。990项unit/contract、既有338项真实依赖回归与新增7项专项分轮通过，4项Milvus跳过；最终全仓类型检查、构建和改动文件Lint通过，全仓Lint受并行新增图片测试的两处多余转义错误阻塞。新增测试fixture两处错误已修，期间其他窗口缺文件导致的收集失败及最终源码通过证据均保留。每轮增加1次配置SELECT，新任务省去1次补写UPDATE，无新SQL/配置键/组件/计费改动，未部署或重启既有服务。见[验收](acceptance/scheduler-runtime-configuration.md)。

## KBIMAGE统一与客户端Markdown往返（2026-11-17，待发布）

Note和手动正文在写入时统一KBIMAGE，查询/展示共用轻量扫描器，无图快速跳过，不再为图片识别构建全文AST。客户端Note只收一个contentMarkdown（手动文本raw_content）标准Markdown；图片路径/Object Key查UUID与下载签名有效期分离，过期链接仍可保存，响应重签。URL fragment定位原节点，同UUID多OCR不混淆；幂等后恢复原OCR/属性，再写hash/revision。原key重试不依赖新正文。签名URL的运输长度和canonical业务上限分别控制，无新增表/缓存/SQL或读取旧格式兼容分支。

1049项单元/契约、368项隔离PG/Redis（4项Milvus跳过）、typecheck/lint/build通过。真实过期下载令牌GET401但PATCH成功、无修改无新版本、编辑保留OCR及原key重放均有接口实测。1MiB合成无图扫描中位389.17→0.28ms，有1图392.09→14.17ms；仅组件实验，不是线上压测。未调用真实模型/解析/OSS，未改App/AGENTS或共享数据、未发布/重启；旧正文仍须发布前盘点。见[完整验收与边界](acceptance/kbimage-unification.md)。

## 文件解析统一外部 OSS URL（2026-11-17，待发布）

按用户明确的底层规则，正式文档、FILE_UPLOAD与后台试用统一只传OSS链接，PDF/Office/TXT/MD/CSV不再本地提取，也不下载再转发。移除Server二进制上传、DOCX Base64、失效下载配置、旧tokenizer及无调用依赖；媒体申请改签发OSS PUT，完成校验仍保留真实完整性/归属/配额保护并改流式读取。资源ID与URL绑定，签名过期及取消/回调恢复补齐。进一步删除无人调用解析旁路/客户端方法、旧正文回退/标题范围/处理状态，；相关工作偏好按用户要求仅作为会话指令，不固化到AGENTS。最终990项单元/契约、338项隔离PG/Redis（4项Milvus跳过）、最后22项直传复测及类型/Lint/构建通过；真实解析服务/OSS均未调用，未部署/重启/写共享库，无本项SQL迁移。其他系统审查条目未包含在本次已修复声明中，详见[实现与验收](acceptance/document-parser-url-contract.md)。

## Worker / Scheduler 空闲资源优化（2026-11-17，待发布）

拆出队列发布器，Scheduler不再加载Worker执行依赖；仅后台两角色健康探针改为启动宽限期5秒、稳态30秒。完整入口隔离容器各90秒采样：Worker/Scheduler CPU单核占比1.079%→0.364%、1.213%→0.479%；Scheduler主进程RSS中位131→106 MiB，Worker内存无明显下降。首次健康约5秒；临时Redis故障约101秒连续4次失败后unhealthy、恢复约30秒后healthy，代价是后台健康状态发现延迟增加。28项真实PG/Redis、25项单元/契约及类型/Lint/构建/Compose通过。未新增SQL/依赖/ENV键或扩展扣费，既有服务未重启、未部署；保留其他窗口累计迁移及兼容声明，详见[验收与局限](acceptance/background-idle-resources.md)。

## 全系统技术债与资源审查（2026-11-17，原始记录；文件链路与依赖已修见上）

按用户要求以当前实现为准减少历史兼容与无调用代码。扫描当前152份src TypeScript文件、14个业务模块及四角色入口、发布策略、依赖和资源，追踪鉴权/工作区、资产/标签、存储/导入、检索、任务/解析节点、配置和管理路径。包含已有未提交修复，不把此前任务预留释放问题重复列为待修；未扩展计费功能或解除此前File线路业务调整暂缓。这里只审查Server；App仅只读核对入口和认证契约，不代表全部未来Pxx或Agent实现验收。

| 顺序 | 当前确认的问题 | 轻量处理方向与证据 |
| --- | --- | --- |
| 已修，待发布 | 解析节点首次订阅失败后，闲置监控缓存失败对象 | 首连/首订阅失败卸监听、断开并清空实例；现有30秒扫描重建，覆盖并发启动和关闭竞态。定向与真实Redis证据见[验收](acceptance/state-stream-idle-monitor.md)，未调用真实云。 |
| 优先 | OSS链接被Worker下载并中转上传，且复制源缓冲 | 用户进一步明确：所有文件由客户端直传OSS，Server接收链接，外部解析服务自行读取；应按外部URL契约移除中转，不以Buffer/流优化继续固化该路径。`integrations/document-extraction.ts:131`的32 MiB输入产生约96 MiB ArrayBuffer实验仅证明现有中转成本，不是实测OOM或RSS峰值。现已按URL契约移除中转，业务接口说明见契约文档，验证见上。 |
| 已修 | RAG为了图片回读并同步解析命中来源全文，无图片也构建AST | 原无图片1 MiB合成Markdown单次约366 ms、RSS前后差约193 MiB，不是线上压测或泄漏。现统一KBIMAGE存储、无图快速跳过/有图轻量扫描，保留跨OCR分块语义，无新增表或偏移缓存。来源读取与哈希校验仍保留，详见[当前验收](acceptance/kbimage-unification.md)。 |
| 已修，待发布 | 笔记列表游标无效，逐条读取详情和全文 | 已改20条游标分页、一次批量列表查询与有界摘要，独立详情保留；42项真实依赖与11项契约通过，见[验收](acceptance/note-pagination.md)。 |
| 优先 | 文件夹恢复无差别恢复此前单独删除的笔记 | `assets/service.ts:31`；缺少笔记自身revision/事件/索引状态转换。记录删除来源，只恢复本次级联删除对象，复用单笔记生命周期。 |
| 已修，待发布 | 每次鉴权UPDATE会话，与业务事务FOR SHARE互阻 | 每次实时验证、活动记录60秒限频且锁忙跳过，保留业务会话锁；73项真实依赖和53项单元/契约通过，见[验收](acceptance/session-activity.md)。 |
| 随后 | OSS stat全量装内存；put/complete/inspect重复核验；删除在持锁事务内做远程IO | `object-storage/aliyun-oss.ts:32`、`storage/port.ts:28,29,62`、`storage/jobs.ts:31`；区分元信息与完整校验，流式核验且复用不可变对象的可信结果；远程删除放事务外，前后短事务保留引用/租约检查。 |
| 已修，待发布 | Scheduler漏接运行时配置上下文 | 每轮快照与创建时保存次数已实现，补投保留旧上限；7项专项含真实入口故障恢复通过，见[验收](acceptance/scheduler-runtime-configuration.md)。 |
| 已修，待发布 | 后台SSE忽略write(false)，慢客户端缓冲继续增长 | 现等待drain并暂停读取、序列化及心跳；100次通知在堵塞期间只读1次，恢复后取最新。1 MiB发送限制、30秒超时；见[验收](acceptance/state-stream-idle-monitor.md)，不是公开API容量测试。 |
| 后续 | 检索先加载全部chunk元数据并拼pointId过滤；索引计划逐chunk SQL和平方级find | `rag/query-service.ts:78,94,103`、`kb/jobs.ts:54,59,60,76`；按发布来源身份过滤后只查命中元数据，保留权限/版本复核；批量SQL及Map寻址。不能简单删除200来源上限，否则放大全量读取；原检索完整性和File/text业务问题保留暂缓记录。 |
| 后续 | 任务/已投递outbox/认证及幂等历史缺少正式留存清理 | 小批次维护、保留未知结果及必要幂等墓碑；过期密文不应长期累积。解析回调正文已有consumed清除，不列为泄漏。 |

明确清理候选：无调用的`loadModelTokenizer`、旧`resources/tokenizers/bge-m3`资源及HF依赖；无源码使用的`diff`/`pdf-parse`（本机pdf-parse包目录约34 MiB，只说明磁盘/镜像占用，不等于常驻内存）；只有单测消费的`stableUuid`/`dedupeByChunkKey`；package重复`release:review`键。固定ali-oss版本已经有getStream，可去旧SDK回退。节点配置继续写退役enabled、运行配置隐式v1/未知字段保留、发布记录单镜像转换均是可收敛的历史格式逻辑；先一次性规范化现有测试状态，再删除运行时双路径，历史已执行迁移不重写。

附加noUnused编译检查只报告`assets/service.ts:192`的basePartRevisionId未使用；这属于接收参数却不执行对应版本约束，不能只删参数掩盖契约问题。已存在整篇Note ETag保护。`recordRunUsage`重复欠账/结清回冲问题仍在，但没有正式调用方，保留为未来结算接入前问题，不在本次扩展扣费。当前应用指标只有HTTP/任务等，后续可补进程CPU、RSS/堆、事件循环延迟、PG池等待及队列积压，以相同样本比较优化前后；本轮不凭空调整容器额度。

证据：`.local/system-audit-20261117/search.json`、`runtime.json`、`runtime-probes.mjs`。Node26.11.0，真实本地函数加明确替身及源码审查；没有本轮真实PG/Milvus/云压测，没有业务代码改动、部署、服务重启、共享数据库写入或付费调用。App api_endpoints与http_auth_repository哈希仍为17bfcbf28b18fb7aa7a23f6e51a9bf0cdcb4f1933eda29b45b61261f7d5606a1、d41d211a7febcb2b53c6603ece3b17c4c471cf638b8ff1669573fc181d10e6d5。

## 任务基础机制加强与扣费范围收敛（2026-11-17，待发布）

按用户最终要求停止额度/扣费扩展，撤回新增自动成功扣款及账本索引方案；上一轮必要预留释放修复保留。通用终态模块独立于计价规则；Scheduler逐任务短事务、整页异常轮转与故障报告，Worker统一锁后租约检查，等待锁后过期的心跳不再复活任务。27项专项、全量323项隔离PG/Redis（4跳过）、978项单元/契约及类型/Lint/构建通过。此前5种交接记录基于可空trace草案，不作为当前严格Schema的新旧混跑保证。累计迁移3→5包含既有0004和并行trace的0005，无扣费新表/模型/索引。未提交、部署或写共享库；见[当前验收](acceptance/task-reservation-recovery.md)。

## 简单traceId贯通（2026-11-17，待发布）

只用X-Trace-Id，删除旧别名、任务执行时补值和Agent通用路由兼容探测。11处业务创建点直接写trace，0005改为必填且无默认值；只在迁移事务初始化现有小规模测试数据，不留运行时修补路径。Server978项单元/契约、324项隔离PG/Redis（4跳过）、Agent321项测试及两仓类型/构建、Server lint通过。严格Schema不支持旧二进制，已据实关闭database兼容声明，未执行共享库迁移或发布；见[当前验收](acceptance/trace-id.md)，不推进Pxx。

## 发布防倒退、幂等与按角色更新（2026-11-17）

复用发布锁和成功记录，补齐普通发布顺序、写库/切换前状态核对及同SHA实际镜像/ENV校验；services现在控制需要替换的角色，未选角色保留成功镜像、配置与容器，新记录逐角色保存镜像身份。新增SQL暂保持四角色更新，因为旧镜像不能接受未知迁移历史；不添加自动回滚，默认修复代码向前发布。267项发布专项、6项宿主候选替身（含15种角色组合）、类型/Lint/构建通过。测试机执行器已安装：当前085de22同SHA重跑成功、旧b729842在checkout被拒绝，两次四容器ID和成功记录均不变，公网ready200；本次没有业务重启或新业务发布，正式生产未接入。先前长度拒绝、持锁等待和替身边界保留，见[验收](acceptance/release-order-and-services.md)。同期业务修复及其迁移仍由各自任务维护，不归本项成果。

## 任务终态额度预留修复（2026-11-17，待发布）

按用户要求仅修P1/P2复核第4项，检索第3项暂缓。Worker、Scheduler、用户取消、文本替换取消和解析确认取消共用事务内额度释放；自动重试保留、手动重试重新预留，未知外部结果不释放。不改表，仅新增0004授予Scheduler释放所需列权限，不增加补偿服务或发布特例。22项新增真实PG用例、前期49项专项及最终全量318项隔离PG/Redis（4跳过）通过；973项单元/契约、类型/Lint/构建通过。迁移3→4、重复执行0新增、逐角色权限与物理外键0通过。未提交、部署、改共享库或业务数据；见[验收与未验边界](acceptance/task-reservation-recovery.md)。其他窗口的发布控制改动保留，本轮不代为提交。

## Server发布候选提交准备（2026-11-16）

发布控制已从当前main单独准备PR #18，包含review与普通自动部署门禁分离，独立工作区232项发布测试、类型/Lint/构建及干净提交review通过。main由owner审核合并；本期Server业务候选继续保持自身不兼容门禁，Agent不参与本次发布。宿主资源限制已调整，鉴权路由与应用尚未切换。后续先合控制再同步test，避免旧main误触发云命令。

## 单项目发布流程复核（2026-11-16）

按用户最新边界，Server只发布自身四角色与migrate，不检查或操作Agent；已撤回前文要求两项目绑定发布的表述。通用候选review与本项目自动部署资格分离，宿主自动门禁保留。Server232项发布专项及独立范围提示调整后的23项通过，类型/Lint/构建通过；仓库外8场景控制器mock通过，明确部分失败需按实际状态恢复。Nginx资源限制已在已授权测试机备份、校验并平滑reload，4个新worker实际65536/8192，业务健康前后通过，应用和鉴权路由未换。控制代码尚未提交或推送，入口与新应用仍未发布；详见[复核记录](acceptance/ingress-auth.md#发布流程复核与独立发布边界2026-11-16后续约定)。

## 统一入口发布前复核（2026-11-16）

核对实际测试成功基准仍为Server b65e7ee、Agent b491b5e，两端及宿主入口尚未迁移。修复内部注销事务会话校验遗漏，补两端入口配置门禁，并在仓库外修复200 MiB上传被100 MiB入口限制的问题。30项真实隔离身份集成、Server相关专项、Agent55项专项及静态/构建通过；目标连接限制、首次配套迁移路径、准确提交CI和目标业务验收仍待落实。未提交、部署、重启或放宽兼容门禁，详见[本轮证据](acceptance/ingress-auth.md#测试发布前复核2026-11-16-2145-cst)。

## 内部 IP / 服务名调用约定复核（2026-11-16）

确认现有 Agent Server 客户端和 Server 服务地址配置均支持 IP / 服务名，无需增加第二套调用逻辑。补齐两仓应用契约与 Agent 配置说明：同网服务名、跨机私网地址、逻辑入口与单实例直连的区别；Server 尚无反向 Agent 业务客户端，不增加无调用方的配置。后续 Agent 扩容由部署侧选择实例，当前固定端口单实例发布仍可能短暂中断。

Agent 身份/地址15项、Server正式地址8项定向测试通过；另以实际配置解析函数验证IPv4/IPv6/容器服务名/逻辑服务名共12项断言通过。首次Server命令同时匹配了忽略目录的历史测试，随后显式排除并重跑，计数仅取正式8项。此次只有文档和模板注释变更，未修改业务代码、真实ENV、网络、运行服务或发布状态；不将配置校验称为跨机连通或滚动发布验证。

## 宿主入口与两仓身份契约收敛（2026-11-16）

按用户决定移除应用内代理容器、Dashboard、分支探测、路由卷和切流脚本，API/Admin恢复各自受限端口。Server适配原生认证子请求的401登录提示和独立Cookie头；用户明确授权后同步修改Agent，删除重复注销/匿名跳转，保留Mastra用户隔离。宿主Nginx和切流候选在仓库外准备，未在Mac安装Nginx，未切换现有运行服务。

Server 903项unit/contract、288项真实隔离PG/Redis（4跳过）、类型/Lint/构建通过；Agent 259项测试、类型、Studio构建和构建产物冒烟通过。真实Nginx与两端代码联调、SSE/重载及延迟鉴权退役通过；身份存储/短信为替身，模型调用0。两仓尚未提交或部署，首次配套切换门禁保留，见[验收](acceptance/ingress-auth.md)与[应用鉴权契约](runbooks/gateway-auth.md)。

## Qwen与检索端口兼容复核（2026-11-16）

小范围核对当前Qwen/1024/FP16、原生/组合检索、内部RAG快照和200ms重排预算，未发现需要追加业务逻辑的冲突。6文件62项专项单测通过，本机公网/云端VPC私密片段仅做脱敏值校验；未调用真实模型、未重跑288项集成、未改预算或服务状态。只修正一处旧BGE文档，见[本轮证据](acceptance/qwen37-vector-switch.md#与可替换检索端口的兼容复核2026-11-16)。

## 搜索底层能力与可替换后端（2026-11-16，尚未部署）

按最新用户边界优先封装检索能力：新增独立KeywordIndex、VectorIndex、HybridIndex端口及工厂，Milvus驱动迁至integrations/search-index；底层不绑定Note/File名称或任意查询DSL。关键词可独立换后端；组合Hybrid分别召回后以RRF融合，模型Rerank继续由上层负责。默认业务沿用Milvus原生混合，纯向量/组合能力通过显式工厂接入，不新增自动部署开关。ES仅预留接口与接线边界，未引入ES SDK或声称实测。

真实临时PG/Redis/Milvus定向48项与914项unit/contract通过，Typecheck/Lint/Build通过。覆盖独立关键词/向量/原生混合Schema、应用融合、权限过滤、稳定ID重试/删除、分路失败等待、替代关键词class适配器与真实PG发布流程。与本轮开始时工作区比较，既有两个Milvus Schema、业务快照/configHash输入和ID算法保持；本轮无数据库迁移、共享集合重建、模型付费调用、业务服务重启或部署。另一窗口Qwen/FP16改动沿用，不能把其已授权集合操作归到本轮。证据`.local/search-index-refactor/`；见[接口、接线和ES扩展约定](runbooks/milvus.md#底层接口与后端替换)。

## 百炼Qwen 3.7与FP16专项（2026-11-16）

替换嵌入/重排及本机ENV，原生1024维与Milvus Float16Vector；用户提供的公网用于本机（包括test环境），云端test/main私网配置已私密准备。按明确授权与执行审批删除并重建唯一旧稠密集合，不备份；原集合和PG索引元数据均0，纯BM25集合保留。内部RAG补接请求级运行配置，7→11及在途快照回归通过。903项unit/contract、288项真实独立PG/Redis/Milvus、类型/Lint/构建与本机Compose通过；真实模型仅做列表GET检查、推理0。保留原200ms重排预算、失败记录和在途发布门禁；未重启应用或发布云端，不推进Pxx。详见[验收](acceptance/qwen37-vector-switch.md)。

## 全仓架构与历史逻辑检查（2026-11-16，问题已复现，尚未修复）

本轮按用户请求检查现有工作区，包括在途网关改动；没有大范围重构、提交或部署。用户进一步澄清：底层是 Note / File 两条入库线路，未来业务名称另定；文本导入是获取方式或内容格式。源码本来只有 note-hybrid / document-keyword 两种索引模式，问题在于 `note/file/text` 又把原始记录来源与入库/查询类别混用。前次“文档存在两套模型”的表述过重，本次更正，不以合并物理表为目标。以下为待修项。

| 优先级 | 确认的问题 | 影响与修复方向 |
| --- | --- | --- |
| P1 | File线路内的原始来源file/text被用作查询类别；documents/query仅选file | 两种来源本来共用document-keyword索引，导入文本仍被文档查询漏掉。拆清Note/File线路、获取方式、内容格式与原始记录引用，统一File的查询/回源/图片/清理边界；不预设业务名称或强制合并物理表。详见[线路梳理与AI任务说明](contract-compatibility.md#note--file-入库线路梳理与调整说明2026-11-16)。 |
| P1 | Billing.recordRunUsage 重复累加 uncovered；settled 后未冲回汇总 | 同一 Run 的 5 点欠账重报两次后，单条 Run 为5、周期汇总为10；结算后 Run 为0、汇总仍10，会继续阻止任务准入。应根据旧/新事实差额幂等更新。 |
| P1 | Scheduler.recover 另行实现任务失败终态，未释放预留 | 耗尽次数的失联任务变成failed，额度仍reserved；releaseExpiredReservations 存在但没有生产调用方。任务终态与预留释放应复用同一事务边界，未知外部结果不能盲目释放。 |
| P1 | RagQueryService.eligible 仅纳入最新200个来源 | 第201个已发布来源在全局检索中消失，指定其ID却可查到。不是显式候选数限制；应覆盖全部授权来源，并避免每次把全部Chunk ID加载后拼成Milvus过滤表达式。 |
| P1 | 文件夹删除/恢复直接批量改Note，绕开单Note生命周期 | 恢复文件夹会复活此前独立删除的Note，Note ETag保持原值；也未走单Note的事件/索引安排。统一状态转换并保留删除来源，不能按文件夹位置无差别恢复。 |
| P1，已修复 | `/internal/v1/rag/query` 漏接运行时配置上下文 | 本次已补接请求快照，7→11及在途一致性回归通过，见[验收](acceptance/qwen37-vector-switch.md)。 |
| P2 | Note列表游标无效且逐条读取完整详情 | 51条记录只返回前50条、nextCursor=null，任意cursor仍重复第一页；50条列表实际205条SQL（含BEGIN/COMMIT）。应实现稳定分页、批量装配与列表摘要，保留详情接口。 |
| P2 | 每次JWT鉴权更新同一会话行，业务事务又持共享锁 | 隔离PG证明：一个业务读取事务可阻塞同会话的下一次鉴权。把有效性校验与活跃时间写入分开，活跃时间写入节流；继续保留注销/封禁即时校验。该复现不是线上QPS或延迟压测。 |
| P2 | 存储stat为全对象GET，删除还在数据库事务内做远程IO | 上传完成及后台inspect重复全量核验；OSS stat可先缓冲整个对象。明确区分元信息查询/完整校验，避免重复读取；把远程删除放到事务外，前后短事务校验，保留幂等与完整性保证。此项为源码调用链判断，未调用真实对象存储。 |

次级清理：`putNotePart` 接收但忽略 basePartRevisionId，已复现；通用TaskEngine内仍写标签业务SQL；StoragePort与各驱动同文件、OSS反向动态依赖LocalAdapter，形成层间依赖环（不等于已出现初始化错误）；索引任务另建pg.Client，连接总预算需包含它；api_idempotency过期不清除密文响应，任务/认证历史也没有明确的回收执行器，应先确定留存和过期键拒绝语义；`diff`/`pdf-parse`未找到源码使用，stableUuid只被自身测试使用。63行生产源码超过500字符，主要是事务、权限和状态转换压在一行，增加漏审成本。

验证证据：扫描144个TypeScript源文件（含1份声明），重点追踪四角色、身份、资产、两条导入链、检索、账本、存储与任务恢复。8项定向复现全部通过，意为确认现存问题，并非修复回归通过；使用自有临时PostgreSQL/Redis，Milvus召回及内部路由测试中的检索过程为模拟，其余事务/查询/锁为真实PG。临时容器/凭据已清理，无既有卷删除、业务库修改、付费服务或App写入。一次新增夹具把UUID owner写成字符串导致失败，修正夹具后重跑；失败与成功日志均保留。

忽略目录证据：`.local/architecture-review/reproductions.log`、`reproductions-fixture-failure.log`、`inventory.json`，定向夹具及独立runner为 `.local/architecture-review.test.ts`、`.local/architecture-review-integration.mjs`。附加 noUnused 编译检查仅报告 basePartRevisionId 未使用，不能将它描述为标准Typecheck失败。本轮未跑全量回归或线上性能测试。

## SSE原配置1000并发复核（2026-11-16）

保持2核/1.914GiB和15秒窗口，将500并发增至1000。直连/Traefik各1000条收到SSE；Nginx及双层路径各507条成功、493个HTTP500。日志和进程限制确认Nginx测试容器1024文件描述符软上限；未调参，不据此断言代理容量差异。补齐客户端HTTP状态观测后完整复核，Traefik1000流对应2000条TCP。临时容器/网络已清理，详见[SSE报告](acceptance/sse-proxy-benchmark.md)。

## SSE 代理短时基准（2026-11-16）

本机隔离模拟源对比直连、Nginx、Traefik、双层代理；最终500并发、各15秒，均完成建连且记录错误为0。HTTP/1.1单层代理均1000条TCP，双层各1000条，未发现Traefik减少连接数量。非真实Agent/模型、非线上容量或自动发现验收；环境问题、废弃样本及复测结果见[SSE基准](acceptance/sse-proxy-benchmark.md)。临时容器/网络已清理，未更改应用及入口配置，不推进Pxx。

# 当前发布状态

现行规则：test 提供业务与清单，main 提供受保护发布流程；本地开发以 test 为基线。2026-11-16 03:03测试发布成功，宿主成功记录与四角色镜像均为 b65e7ee；本期解析排队/回执修复已上线。正式生产尚未初始化。以下早期条目按历史保留，不作为当前部署指令。

# 当前开发进度

## 文档解析排队状态与重复图片回执修复（2026-11-16）

真实管理 API 定位 RT-Thread 试用因远端 queued 被误判为未知状态而失败；共用客户端已接受排队状态并继续等待，保留未知状态拒绝及不重复提交。跨页复用图片允许存储及归属一致的重复回执，冲突仍拒绝。最新基准832项unit/contract、277项真实隔离PG/Redis（1项Milvus跳过）、类型/Lint/构建和发布清单通过；PR #16合并为b65e7ee，测试Action第二轮五阶段5/5通过、无强退，四角色健康。首轮历史OOM标记导致阶段4中止、Admin短暂中断，恢复后同候选重跑成功，失败证据保留。原RT-Thread远端任务最终419/419页完成，与325页电子标书结果在已部署镜像中均通过校验，未修改远端调度或评估全文准确率。不推进Pxx，详见[实测、恢复与发布](acceptance/document-trial-api-20261116.md)。

## 节点默认接收任务与试用就绪诊断（2026-11-16）

移除节点级接收新任务开关，所有已登记节点默认可选；0003将退役DB字段固定true供旧容器交接，新接口不再暴露或接收。实际解析机只读确认Stopped，试用提交前增加有界健康检查以区分服务未就绪和提交后结果未知。无真实PDF重发、无改旧迁移；验证及发布边界见[验收](acceptance/node-defaults-and-parser-readiness.md)。

## 测试环境启用解析调用（2026-11-16）

该阶段用户明确要求开启当时的部署级解析调用开关并发布测试服（当前代码已移除该开关）；已准备沿用现有凭据的候选快照，新增本期配置断言。无数据库变化，开发默认不变。见[候选记录](acceptance/parser-api-enabled.md)。

## README 与线上云控制环境规则（2026-11-16）

README 按实际工具/版本、依赖、四角色关系、首次运行、配置、开发检查、发布下线及规范重写。明确本地 development、线上测试 test、线上生产 production；后两者默认允许云控制，保留显式 false 和 RAM 授权要求，不连带开启私网解析调用。测试发布清单按实际成功 ce1123e 更新，写库前逐角色校验 APP_ENV、云控制开关及完整 RAM；隔离 CI 显式禁止云操作。817项unit/contract、275项真实隔离PG/Redis通过（1项Milvus跳过），静态检查、构建与15份Compose角色配置通过。已执行迁移、App、真实ENV和云资源未修改，未发布本期候选，验证和待部署项见[环境验收](acceptance/cloud-control-environments.md)。

## Main 业务更新与测试发布准备（2026-11-15）

将本轮42个业务改动文件移植到实际成功版本0771fd5，保留冻结迁移和排空设置；补齐关闭云控制时遗留ECI checkpoint不得创建实例的遗漏。当时测试机候选暂定直接部署main（该尝试在预检失败，现已恢复test业务/main控制），保留人工Merge和Action。API关停期间已接入普通请求继续完成，四角色真实HTTP回归通过；Typecheck/Lint/Build、771项unit/contract、275项真实隔离PG/Redis通过，1项Milvus跳过；SQL版本2→2、首次与重复应用均为空。该历史候选已合并但未发布成功，后续test更新已通过验收，详见[本期验收](acceptance/main-update.md)。

## 脱敏异常堆栈与 Dozzle 排查（2026-11-15）

公共500/DomainError 5xx写入脱敏err原因、堆栈/原因链，沿用traceId并附角色、实例、路由模板和状态；RAG/短信/上传保留包装原因，客户端提示不变。四角色启动启用source maps，真实Node26.11/容器26.12编译产物验证到TypeScript行号。12项专项、679项unit/contract、274项真实隔离PG/Redis通过（1项Milvus跳过），静态检查/构建通过；无新依赖/组件/SQL。未执行线上部署，随新版本生效，见[验收](acceptance/error-diagnostics.md)和[日志手册](runbooks/application-logs.md)，不推进Pxx。

## 解析节点云控制、内网调用与发布清单（2026-11-15）

主界面只读显示实例状态及独立的解析API连通性，Running即实例在线；私网API不可达不再阻塞手动开机完成。云控制由独立开关授权，完整RAM凭据或已启用节点调用时默认允许，可显式禁止；私网调用开关仍默认关闭。手动开机只用云接口，经维护队列短步骤与SSE更新；即使未参与自动调度，完成后仍按空闲时限节省停机。运行方式胶囊沿用已保存mode，不推断计费。后台删除新增入口，服务仅UPDATE已存在节点；新增须随代码发布。667项unit/contract、274项真实独立PG/Redis通过（1项Milvus跳过），静态检查/构建和本地Chrome通过；云接口为替身。未改Schema/迁移、App或实际ENV，未开停云机；测试服本轮未发布，不推进Pxx，见[验收](acceptance/processing-node-status.md)。

## 人工发布、分支分工与阶段进度（2026-11-15）

测试发布改为人工 Merge 后再从 main 人工启动 Action，main 提供控制代码、test 提供已通过同 SHA push CI 的业务版本；补齐远端五阶段进度与终态复核边界。737 项 unit/contract、Typecheck/Lint/Build、48 项宿主 mock 和 Skill 静态检查通过；本轮真实隔离 PG/Redis 275 项通过、1 项 Milvus 跳过，f80→候选 SQL 2→2、首次与重复应用均为 `[]`。main/test 规则、test/production 环境限制及 owner 审批已保存并 API 回读；owner 的 PR-only 例外不绕过原 main PR/CI 规则，尚未用实际协作者反向实测。RAM 环境 subject 和宿主安装已核对，四角色未重启。

[PR #4](https://github.com/kyriswu/huahuo-server/pull/4) 已由用户合并为 `0771fd5`；main/test 同 SHA push CI 通过后，用户手动运行 [Action 43713175343](https://github.com/kyriswu/huahuo-server/actions/runs/43713175343)，五阶段通过。四角色实际健康，保留当前和上一成功镜像；本次发生到期强退，结果为 `OK_WITH_FORCED_DRAIN`，不是所有旧工作自然完成。该轮业务来源为 test，与 main 同提交；后续曾尝试直接main但预检失败，现已恢复test业务/main控制。生产目标和云角色未接入。见[手动发布验收](acceptance/manual-release.md)及[团队操作](runbooks/team-releases.md)。

## 可复用发布规范、Skill 与迁移验收（2026-11-15）

在已完成的测试机发布基础上，新增仓库 skill、单份发布清单、冻结历史迁移、写库前纯只读检查、迁移后按角色 SQL 断言和配置门禁。每次隔离集成测试先按实际成功 SHA 的 SQL 升级到候选；本期用增量 0002 给已有单行配置补入默认十分钟退出预算，旧版迁移保持不变。数据修正依据规模、锁、时长与恢复条件决定随发布或独立运行，不机械强制双写/独立回填。675 项 unit/contract、275 项真实隔离 PG/Redis（1 项跳过）、Typecheck/Lint/Build 通过；宿主控制流另有 39 项 mock 演练，真实启用状态见[验收](acceptance/standard-release.md)，操作规范见[标准发布](runbooks/standard-release.md)。

后续 [Action 43705816086](https://github.com/kyriswu/huahuo-server/actions/runs/43705816086) 已发布 f80a0c2；实机确认四角色 healthy、DB 版本 2、排空默认值 600000、物理外键 0，并保留当前及前一成功镜像。结果为 `OK_WITH_FORCED_DRAIN`，API 入口排空与旧容器退出有到期强停，不能称全程无中断；仅通过 health 范围。

## GitHub 真实合并演练与测试机发布准备（2026-11-15）

全部工作区改动经 PR #1 合入 main `58da15340d60709065a9522e3b3a1887f08e22f7`，PR 和 main push 的 Server CI 均真实通过，分支保护已启用。新增测试机 workflow 和固定云助手调用器处于下一分支，48 项本地替身测试及全量 561 项 unit/contract、Lint/Typecheck 通过。云助手只读诊断定位旧镜像基线哈希不匹配导致四角色 unhealthy；未更新服务或数据库。用户随后确认云端授权，专用 OIDC 发布身份和固定命令已创建，宿主安装及真实 workflow 部署继续验证，见[接口及状态](runbooks/test-server-release.md)。

## 默认发布冒烟与 Actions 接口（2026-11-15）

新增固定六次 GET 冒烟、AI 编写约束、可复用生产调用接口和 PR/main/手动触发的 Server CI。完整 513 项 unit/contract、247 项真实隔离 PG/Redis（1 项 Milvus 跳过）、类型/Lint/构建通过。用户确认先留凭据接口，并授权全部工作区改动参与下一步真实 GitHub 演练；本机结果不代表线上部署。见[验收](acceptance/release-smoke.md)。

## 上线前真实服务验证待办（2026-11-15）

用户要求真实链路稍后再测，先登记[上线前待办](acceptance/pending-live-verification.md)。真实 PDF → Xberg → 正文/OSS 图片 → 资料 BM25，以及笔记真实 Embedding/Milvus/Rerank、按需开停机/并发/文件限额和实际 Prometheus 抓取均待云上执行。此前 481 项 unit/contract、244 项集成通过属于隔离回归，不能称为完整真实链路验收通过；本轮只读核查连接配置、运行参数与 ECS 状态，没有调用模型、解析器或启停云机，不推进 Pxx。

## 16核32GiB目标的任务与容量策略（2026-11-15）

通过真实Admin保存内容并发8、维护2、AI/商业各1、下载300秒、上传/源文件各200MiB、用户额度10GiB；自动执行3次与重试间隔保留，运行配置revision3→5，节点revision7/名额16/不在线不变。调用端总文件预算改为读现有源文件配置，补齐远端200MiB字段/201MiB请求部署片段；Admin试用保持32MiB有界内存。486项unit/contract、243项真实独立PG/Redis通过（1项Milvus跳过），静态检查/构建通过。现有四角色同镜像healthy/readiness200，Chrome重载及数据库值核对通过；未改Schema、主ENV或凭据，未开云机。真实200MiB解析须内网应用远端限额后验收，见[验收](acceptance/runtime-capacity-16c32g.md)，不推进Pxx。

## 云端 Milvus 与隔离回归通过（2026-11-15）

按用户要求连接已有云端 Milvus，使用随机独立测试 database/collection，PG/Redis 仍为本机隔离 tmpfs 依赖。修复标签任务查询误将无关纯文本 cast 为 JSON；统一测试快照和连接目标，新增清理归属保护。最终 481 项 unit/contract、244 项集成回归全部通过、零跳过，typecheck/lint/build 与 development/test Compose 校验通过；Worker 排空及共享队列交接通过。三轮云端测试库均已清理，实际 ENV 和只读 App 参照哈希未变；模型、解析器仍为替身，未执行应用部署，不推进 Pxx。见[隔离回归验收](acceptance/cloud-milvus.md)。

## 共享队列、Worker 优先的轻量发布（2026-11-15）

用户选择保留共享持久队列，API/Worker/Scheduler 同机成组放置、更新时按 Worker → Scheduler → API 交接；Admin 可独立。复用已有暂停、租约及Outbox，不增加组归属/组内队列/版本路由或发布控制器。新增回归验证两个旧Worker停领后，新Worker完成旧API积压、旧API排空期间仍到达的请求及新API任务，均一次attempt；首次fixture缺少Scheduler补偿导致的失败已留证并修正。243项真实隔离PG/Redis通过（1项Milvus跳过），类型检查/Lint通过；本轮只改测试与文档，未改业务代码、Schema或执行部署，不推进Pxx。见[轻量发布验收](acceptance/worker-first-release.md)。

## 手动启动与正式文档异步回调已本地验证（2026-11-15）

恢复前重新核对同期代码，保留指标、排空、服务地址及纯内存 Admin 试跑边界。手动启动经维护队列短步骤执行并用 SSE 推送；正式解析提交后让出 Worker，认证回调持久保存再唤醒，约60秒单次查询仅作补偿。473项unit/contract、241项真实独立PG/Redis通过（1项Milvus跳过），静态检查和完整构建通过。现有开发库无损同步，节点revision7/async、运行配置revision3、物理外键0；四角色同镜像healthy/readiness200，Chrome核对实际后台。云节点仍关闭，未真实开机或调用解析；实机回调网络待内网验收。见[验收](acceptance/document-async-events.md)，不推进Pxx。

## Admin 试跑只读配置、零业务写入（2026-11-15）

现有单一试用弹窗改为直接调用已可访问的解析API，状态/结果仅内存；移除试跑审计、节点分配、回调入库/恢复、机器调度和sessionStorage。唯一未上线基线删除试跑专用字段/索引及Admin回调表权限，用户正式任务的持久链路保留。473项unit/contract与239项真实隔离PG/Redis通过（1项Milvus跳过），静态检查/构建通过，零写入及中断不恢复已验证；未同步现有库或部署，停在专项验收点。见[试跑简化验收](acceptance/admin-document-trial.md)。

## 用户侧稳定优先，Admin 试跑允许中断（2026-11-15）

用户明确 Admin 仅用于验证功能，试跑可在发布/重启时中断并重新发起；不为试跑新增状态/结果持久化、跨副本接续或强制实例亲和，不作为发布或扩容阻塞项。最高优先级仍是用户侧 API、上传、已受理任务和回调一致性；管理配置校验及必要的共享节点占用核对/资源回收保持。已同步部署契约和验收边界，仅文档调整，无应用/Schema/环境改动，不推进 Pxx。

## Admin 独立部署服务地址（2026-11-15）

按最新范围保留 API/Worker/Scheduler 部署组，优先 Admin 独立。新增 API_SERVICE_BASE_URL，认证解析回调使用可配置的 API 域名/IP；留空继承显式 APP_PUBLIC_BASE_URL，不再猜测当前进程的 localhost。Compose 向调用角色注入地址，后台自身 URL 与业务公开 URL 保持独立。473项unit/contract、25项Admin相关隔离集成通过，类型检查/Lint/构建通过；完整回归另有1项Worker排空用例失败，见[验收](acceptance/service-addresses.md)。数据库/OSS/缓存共享方案不在本轮，见[服务地址手册](runbooks/service-addresses.md)。

## 容器演练与可组合部署边界（2026-11-15）

按用户要求保持统一仓库/镜像，角色可任意组合放在同机，也可跨机独立扩容，不要求一角色独占一台服务器。真实历史镜像→当前镜像因唯一基线校验和不匹配被拒绝，未更改真实数据库。当前镜像分角色切换与回切通过：322个鉴权请求零错误、27秒上传完整、两任务各一次attempt、管理会话及未知可选配置保留、双Scheduler时间窗去重/存活副本继续工作。整套角色同时重叠出现测试OOM，真实多机及跨版本回滚仍未验收；主栈未更新，不推进Pxx。见[演练](acceptance/release-rehearsal.md)与[部署契约](runbooks/role-deployment.md)。

## 应用发布基础加固（2026-11-15）

完成 SIGUSR2 readiness 排空、按角色有限退出、Worker 暂停续租与新实例接手、Scheduler 停扫描及监控、共享配置兼容读取/严格写入/版本门禁、认证回调收敛解析 intent 和取消交接。465 项 unit/contract、237 项真实独立 PG/Redis 集成通过（1 项 Milvus 跳过），typecheck/lint/build、两套 Compose 静态校验通过。未部署主栈、迁移实际数据库或调用付费服务，不推进 Pxx；真实入口切流/跨版本回滚等边界见[验收](acceptance/release-hardening.md)。

## Prometheus 指标接入（2026-11-15）

新增共享 Registry、HTTP 完成计数/耗时、数据库提交后的异步任务结果计数与四角色独立抓取端口。环境标签来自现有 APP_ENV：本地 development、测试 test、生产 prod。真实 loopback HTTP 与隔离 PG/Redis/BullMQ 专项通过；初期工作区解析/任务失败已保留原始日志，最终全量465项unit/contract、237项隔离集成通过（1项Milvus跳过），静态检查/构建通过；总数包含工作区其他改动。现有开发环境及云环境未部署本轮指标。见[监控手册](runbooks/prometheus.md)和[验收](acceptance/prometheus.md)，不推进 Pxx。

## 已部署 ECS 按节点调用与配置简化（2026-11-15）

当前CPU ECS无需镜像名或提取JSON，按需唤醒后直接调用已有Xberg API，默认省略config沿用服务端配置。全局四项解析设置移除，同步/异步与可选覆盖随节点快照；核心页面仅名称/实例ID/地址/并发/空闲停机/在线状态，其余折叠，试用仍位于解析与模型Modal。436项unit/contract、223项真实隔离PG/Redis通过（1跳过），静态检查/构建和Chrome桌面/移动验证通过。现有开发库无损调整，四角色已更新且healthy/readiness200；不开云机，内网PDF/Office仍待部署后实测。见[配置验收](acceptance/runtime-configuration.md)。

## ENV清理与RAG后台参数（2026-11-15）

清理主ENV、旧本地ENV和6份示例的已迁DB/失效项，删除重复解析机模板；现用凭据与其他设置保留。后台新增“RAG 与检索”12项参数，Note开关归功能分类；先将当前值导入原JSON记录再删ENV，配置revision2、节点与业务数据不变。执行快照、构建时限和检索客户端换参已接线，无ENV回退。435项unit/contract、222项真实隔离PG/Redis通过（1项Milvus跳过），静态检查/构建及Compose展开通过。未调用云资源或付费模型，见[验收](acceptance/runtime-configuration.md)。

## 试用弹窗与节点单条JSON配置（2026-11-15）

文档试用入口收进“运行配置 → 解析与模型”的Modal，取消独立菜单/页面；关闭重开保留状态并刷新已保存的配置。节点16项参数收拢为config jsonb，同一行原地更新、revision只递增，不建版本表或旧列兼容路径。现有开发库无损转换保留原CPU节点1条、版本3/并发16/文档音频能力，业务数据不变、物理外键0。434项unit/contract与220项真实隔离PG/Redis通过（1项Milvus跳过），静态检查/构建通过。Chrome已连接验证真实主后台Modal；文件自动上传被扩展文件访问设置阻止，CPU实机仍StopCharging，未开始PDF/Office解析。见[试用验收](acceptance/admin-document-trial.md)和[配置验收](acceptance/runtime-configuration.md)。

## Admin文档试用与旧入口清理（2026-11-15）

现有后台新增文档试用，复用业务解析配置/客户端/节点占用，只展示Markdown/JSON和阶段耗时，不创建笔记、资料、入库任务或索引。节点状态按用户要求显示“在线 / 不在线”。旧ENV加载器、假AK校验、无用参数与未使用旁路已清理；构建清除旧生成产物。434项unit/contract、219项隔离PG/Redis通过（1项Milvus跳过），typecheck/lint/build通过。现有主环境按原账号/数据更新，PDF/Office仍需CPU完整配置及可用节点。见[验收](acceptance/admin-document-trial.md)。


## 现有本地环境已启动（2026-11-15）

用户随后明确要求不用隔离环境，启动当前项目。已核对原RDS基线与HEAD一致、新基线仅追加3张配置表，在事务内新增表/索引/授权并导入5项原非秘密业务配置，最后CAS更新基线校验；没有重跑整份0001、清库、修改原账号或重置凭据。用户、会话、工作区、笔记、资源及任务行数前后一致，物理外键仍为0。

现有主Compose的api-server/admin/worker/scheduler已使用同一完整构建镜像更新，四者healthy/readiness200；未建立新数据库/隔离栈或改动已有卷。Admin在 http://127.0.0.1:3001/admin#configuration ，沿用原账号。HTML/JS 200，匿名配置接口401，API-server同路径404。当时CPU节点及解析调用保持关闭（当前代码已移除部署级调用开关），未开停云机器或调用解析。运行证据：.local/runtime-config/start-existing/runtime-result.json、database-sync.jsonl；镜像完整构建日志image-build-full.log。首次窄范围打包发现缺少API依赖，已改为锁文件完整构建并通过四角色模块导入/启动验证。


## 分类运行配置与 Admin 页面（2026-11-15）

处理节点与解析/任务/上传容量/计费策略/功能开关改由数据库管理，Admin按类型展示，参考4111登录页的黑白灰风格。机器唯一登记、任务节点快照、文档/音频共享占用、排空改配置、未知占用阻断、可选A10 ECI回退及修改审计已接线。CPU节点/提取模式/部署总开关保持关闭，音频协议未接入。

435项unit/contract、215项真实隔离PG/Redis通过（1项Milvus跳过），typecheck/lint/build通过；Chrome工具仍不可连接，未作渲染/交互验收。仅更新代码/唯一初始化基线及本机ENV项整理，未写实际RDS、重建主Compose或调用付费服务。App只读哈希一致，停在本轮代码/API验收点，不推进Pxx。见[验收](acceptance/runtime-configuration.md)与[手册](runbooks/runtime-configuration.md)。


## 通用文档解析CPU ECS目标替换（2026-11-15）

按用户要求改为 `i-2zejbbo2svjieb44tqy8`，cn-beijing、64核/128GiB，私网 `172.18.102.103`。本机目标/示例/手册同步，实际触发开关仍默认disabled；A10回退关闭，CPU完整提取参数待提供，未发送旧CUDA配置。正式适配器真实只读校验与Compose静态展开通过，既有29项mock单元通过；未执行开停机、解析、部署或迁移。新实例末次查询Running，非本轮启动。App只读，不推进Pxx。见[验收](acceptance/document-parser-cpu-target.md)。

## 新prod-callback镜像 / 8核A10全文实测（2026-11-14）

ECS真实启动NoStock后取得最低档8核/30GiB A10 ECI，新digest `152b65be…31a6c7`；325页核心353.849秒，完整请求361.897秒，325页/97表/768图引用，751对象SHA/解码全通过。UUID规范化后与旧48核A10全文一致，已知漏字及表格问题仍在；GPU均值4.16%、CPU1.709核，完整原始日志/时序/报告导出。

调用侧切换新状态/结果分离协议，补202/410与终态ack；真实标签查询误报修为专用ListTagResources并严核归属。430项unit/contract、201项隔离PG/Redis通过（1跳过），静态检查/构建通过。ECI及753临时对象已清理，原PDF/ECS节省停机保留；业务回调路由/主栈未部署，App只读，不推进Pxx。见[验收](acceptance/xberg-a10-prod-callback.md)。

## A10 按量 ECS 缺货回退 ECI（2026-11-14）

既有解析机运行库增加可选回退：指定 A10 ECS 启动明确 NoStock 才创建 A10 NoSpot ECI，原队列/信号量共用；Redis 持久归属与意图，模糊提交/删除不重复申请，未知任务不释放，空闲删除确认后下周期优先 ECS。配置示例包含四交换机、8/16/32/48核单A10优先级与内网 r4 镜像。默认关闭，实际 `.env`、云资源和业务容器未操作，不推进 Pxx。验证和限制见[验收](acceptance/document-parser-eci-fallback.md)。

## 图片 UUID 规范化与按需展示（2026-11-14）

Note 保存先将已验证自有图片地址归一为稳定 UUID，再计算幂等摘要／SHA／差分；签名刷新不产生新 revision 或索引。当前正文引用与历史 part pin 分开，update 附件同步生效。编辑响应以独立 displayMarkdown／imageLinks 展示临时链接，规范正文保持不变。既有查询默认图片 ID，仅 links 模式为最终复核后的 topK 收集并解析图片，不读取原图或批量签全文图片。

404 项 unit/contract、178 项真实隔离 PG/Redis/Milvus integration 和 typecheck/lint/build 通过；模型／解析／OSS 签名使用替身，不冒称真实供应商通过。App 只读且相关哈希一致，唯一迁移未改、外键 0；未部署主 Compose 或写开发 RDS/OSS。用户确认套餐／存储额度含义，已记录目录、计量和缩容方案，尚未实施迁移／套餐联动。不推进 Pxx。见[图片验收](acceptance/markdown-images.md)与[资源方案](runbooks/user-storage-layout.md)。

## Admin 基础只读用户页面（2026-11-14）

既有后台新增“用户管理”，展示昵称、用户 ID、已验证的脱敏手机号、状态和注册时间；支持昵称/完整 UUID 查询、状态筛选、20 条分页、刷新及复制 ID。只读管理 Session 路由与访问审计已接线，JWT、导出和用户写操作均不在本轮。

394 项 unit/contract 与 167 项隔离真实 PG/Redis integration 通过（另 1 项无关 Milvus 用例跳过），typecheck/lint/build 通过。Safari 使用独立测试库验证实际登录、列表、筛选/分页、空结果、复制及桌面/390px 布局。开发 RDS 仅同步列级授权与基线校验，用户数据不变；本机四角色已更新窄范围覆盖镜像并全部 healthy/readiness 200。App 前后哈希一致，未修改。本轮不推进 Pxx，也不宣称整个 P14 完成。见[验收记录](acceptance/admin-users.md)。

## 服务器运维职责移出仓库（2026-11-14）

域名入口、TLS 与证书续期的配置、脚本和运维文档已移出仓库，由宿主机独立管理；项目只维护应用监听、公开 URL 与可信代理设置。应用代码、Compose 和运行参数未改，本项目及远端解析服务保持停止。

## 测试服务器 PDF 真实复测（2026-11-14）

2页原生文本与扫描 PDF 通过真实 Xberg、OSS、PostgreSQL、Redis 和内网 Milvus 完成解析、关键词入库、查询及删除，权限隔离与产物完整性通过。随后325页完整 PDF 复测未通过：先遇 Worker 128MiB 临时磁盘 `ENOSPC`，重试解析后远端异步任务返回404，未完成全文入库及查询。详细结果和证据统一保留在[文档提取验收](acceptance/document-extraction.md)。

两轮临时数据均已清理，原 PDF 保留；远端解析机已确认 `Stopped + StopCharging`，本项目容器恢复停止。原 `.env`、Schema 和凭据未改，未实施同步复测、任务保留时间或临时磁盘调整。测试服务器缺少 App 源码，App 验收为 `UNVERIFIED_APP`。
## Xberg 接入现有文件与关键词流水线（2026-11-14）

现有 `/api/v1/rag/ingestions` PDF/Office 任务和 `FILE_UPLOAD` 已接到同一提取器/ECS-Redis 运行库，后续复用 document-keyword/BM25，不调用 Embedding/Rerank。完整 config 与母文件/解析批次 UUID 在受理时持久化；同步/异步、已知 job 恢复只 GET、模糊提交阻断、取消/删除晚到结果 fencing 已接通。规范正文原样保存，完整 JSON 无损 gzip、图片上传回执/资产关联另存；provider 转换前字节位置不冒充规范正文坐标。

394 项 unit/contract、160 项隔离 PG/Redis/Milvus integration 通过，新增19项协议单元与12项现有流程集成，包括真实 BM25 检索、资源重用/同批次去重、异步恢复、取消竞态、删除防晚发。外部提取服务为 loopback 模拟；按用户要求没有请求 `172.18.102.101`、ECS 控制面、OSS 或生产付费服务。本轮不改真实 `.env`、App、Schema/迁移或业务容器，应用默认关闭，已提供 VPC 测试配置。见[手册](runbooks/document-extraction.md)与[验收](acceptance/document-extraction.md)，不推进其他 Pxx。

## 文档解析机按需运行库（2026-11-14）

完成 `withDocumentParser` 与 ECS 电源适配：地址/策略可配置，当前单实例 ECS，未来可切长期在线 API；Redis 原子去重、FIFO 等待、全局并发默认 1、过渡锁及未知结果阻断。空闲默认 60 秒，Redis 事件驱动一次性定时器，仅未完成状态保留每分钟兜底；确认 `Stopped + StopCharging` 后持久标记并取消全部兜底，重启继续等待请求事件。仍在既有 scheduler 角色内运行。

375 项 unit/contract、146 项隔离 PG/Redis/Milvus integration 通过；其中新增 38 项 mock/虚拟时钟测试与 26 项真实 Redis/Lua/PubSub 测试。typecheck、lint、build、Compose 配置边界通过。只读确认指定北京 ECS 为按量 VPC/A10、`Stopped + StopCharging`，未执行真实开停机或解析。实际 `.env`、App、业务库和运行容器均未修改，默认 disabled；解析协议客户端/业务任务接线尚未实测。见[使用手册](runbooks/document-parser-machine.md)与[验收](acceptance/document-parser-machine.md)。本轮为基础设施增量，不推进 Pxx。

## 同镜像A10全文复测完成（2026-11-13）

按用户要求只申请A10，第一轮取得48核/310GiB/单A10，北京I；325页同镜像同请求351.727秒，对照T4的1411.127秒约快4.012倍（CPU档位也不同）。核心345.976秒、OSS2.368秒，GPU均值4.43%、容器CPU1.50核；图片/表格和OCR工作量核对，19/62页已知漏字未修复。实例及测试对象已清理，完整报告/正文/日志/采样导出。详见[本轮验收](acceptance/xberg-a10-kbxml-retest.md)。

## Xberg OSS/KBXML在T4全文实测完成（2026-11-13）

扩展T4及市场价抢占后，最终北京I的8核/31GiB/单T4按量成功；325页HTTP1411.127秒，核心1401.431秒、OSS4.292秒，97表格、768图片记录/751去重对象全部校验。GPU均值5.26%、容器CPU1.35核；19页ISO9001与62页图中文字仍漏，质量未全部通过。实例及临时对象清理，完整正文/日志/采样已导出；未改业务/App/数据库。详见[验收](acceptance/xberg-oss-kbxml-trial.md)。

## Xberg OSS/KBXML核对与申请未完成（2026-11-13）

新镜像digest c8ad143d…783e25/build xberg-kbxml-v1-20261113-r4已静态核对；新增北京I交换机已加入本机GPU配置。T4单区/四区及A10两档实际申请均NoStock，关闭缓存和570驱动也未成功，无325页解析或性能结果。所有自有调度实例和临时输入已清理，新镜像缓存Ready并保留。长期GPU仍disabled，未改业务/App/数据库。详见[本轮记录](acceptance/xberg-oss-kbxml-trial.md)。

## Xberg A10原生优先全文实测（2026-11-13）

用户允许其他A10配置后，8核档库存为空，使用16核/60GiB/单A10完成同源325页：342.025秒、1.052秒/页、97表格、768图。GPU平均4.54%、CPU平均1.53核，末尾132.86秒GPU0/CPU约1核；第19页9001:2015漏字，质量未全部通过。实例与3临时OSS已清理，自动缓存Ready并保留复用；未改业务/App/数据库/角色，长期GPU disabled。详见[本轮验收](acceptance/xberg-a10-native-first-trial.md)。

## 阿里云短信服务与当前 App 参照（2026-11-12）

已接入官方 SDK 4.6.0 的单条模板发送与回执查询，并接通既有登录 OTP Provider。命令行 `sms preview/send/query` 复用同一服务；双重关闭 SDK 自动重试，未知发送结果保留 pending、同键不重发。现有真实签名/模板只读审核核对后，使用用户授权的号码只发送一条，运营商回执 delivered，用户确认收信。手机号只留脱敏证据，验证码不落盘。

App 当前为 `../huahuo-ai`，原 `huahuo-app` 仅为历史参照。活动规范、默认脚本、参照配置和清单已更新；当前 Git 已初始化但没有 commit/origin，正确登记 GIT_UNBORN。新 App 认证请求与现行契约一致，未改或运行 Flutter。

Typecheck、Lint、Build、337 项 unit/contract、120 项真实隔离 PG/Redis/Milvus integration 通过；其中短信故障/幂等集成使用模拟供应商，单次真实送达单独留证。测试临时容器已清理，Schema/迁移/开发数据未改，业务四角色未重建；实际 env 只补已验证的签名/模板配置，原模式及凭据保留。详见[短信手册](runbooks/sms.md)，本轮不推进其他阶段。

## Xberg cuda-t4 新图片策略全文实测（2026-11-12）

同一325页/257页OCR清单按用户新配置完成首次请求806.159秒，8核/31GiB/单T4；返回325页、97表格，但22页CUDA错误均仅保留原文，第21页证书关键内容丢失，图片导出0。GPU平均8.19%、CPU2.47核，完整179,549字节服务日志已落盘校验。相比旧924.558秒少12.8%不能当等质量提速；实例及3临时OSS对象已清理，业务/App/数据库/角色未改，长期GPU仍disabled。详见[本轮验收](acceptance/xberg-cuda-image-policy-trial.md)。

## 移除 MinerU 文件解析适配器（2026-11-12）

在线/Mock客户端、ZIP/图文OCR绑定、Worker分支、供应商快照/身份、5个专属env、Compose注入、测试脚本与fflate依赖均已删除；本机2份env和6份示例同步，其余配置哈希/权限保持。通用文件入口保留UTF-8文本/Markdown/CSV；PDF/Office在受理前HTTP400且不建任务，原生文本无需模型提供方。旧正文/图文资产和查询权限保留，唯一基线删除5个供应商列定义，未操作业务库或App。

309项unit/contract、118项真实隔离PG/Redis/Milvus integration、Typecheck/Lint/Build/Compose/diff通过，业务Schema外键0与索引/CRUD回归通过。临时测试容器已清理，无卷或开发库删除。业务容器尚未重建，运行时需采用新镜像后生效；完整范围和校验异常记录见[移除验收](acceptance/mineru-removal.md)。不推进其他Pxx阶段。

## FunASR 单 T4 申请（2026-11-12）

已创建并保留 `eci-2ze2499g6uixsafwn1sq`，北京 H、4 核/15 GiB/单 T4，用户指定 FunASR 镜像锁定摘要，默认命令、私网8000；模型/CUDA/鉴权通过。用户随后要求结果，原音频实际7438.608秒，实例音频上限调为10800后完整POST一次：HTTP200/101.157秒、模型85.536秒、1523字符/218分段/4聚类标签，但文字97.85%为“嗯”，质量未通过。原始JSON/文字/分段/指标已导出；OSS导出403后直接ECI恢复，无重复转写，临时输出HEAD404、源文件不变。抢占缺货后NoSpot约11.63元/小时，3600秒期限预计14:12左右退出，未挂NAS；实例仍Ready。无业务、App、数据库或Compose角色改动，长期GPU仍disabled。见[实例与音频记录](acceptance/funasr-eci.md)。

## Xberg cuda-t4全文325页（2026-11-12，已收尾）

同一完整325页PDF、257页OCR清单、批次1，单T4/16核62GiB；请求924.558秒（15分24.6秒），返回325页/197,537字符/97表格。18页整页GPU OCR/cuDNN报错：17页内嵌图片重试恢复、1页保留原生文本，recovered=true不代表原整页路径修复，41条警告保留；不能当全部OCR通过。GPU平均7.43%、显存峰值1.44GiB，末尾176.6秒GPU0而CPU平均13.56核；比历史CPU全文慢3.88%，条件不同仅供参考。

默认服务/核心/权重/推理库未改，无复杂自动判页/区域OCR接线；实例与2个临时OSS已清理，原PDF及全部结果/阶段/采样/失败页导出。报价16.41元/小时，整轮计算费估算5.08元非账单。长期GPU disabled，详见[全文CUDA验收](acceptance/xberg-cuda-full-trial.md)。

## Xberg cuda-t4选择性OCR（2026-11-12，已收尾）

同源20页、原5页OCR清单、单T4/16核62GiB。原默认批次6三次均cuDNN Conv.2错误（HTTP200但summary.errors=1、无正文）；仅以官方rec_batch_num=1复核成功，20页/10,375字符/2表格，热请求18.633/18.634秒，慢于历史8核CPU10.477秒。GPU均值8.33%、显存969MiB，未拉满；原第20页证书邮编漏1个0，不能当默认配置/等质量验收通过。

未改核心、权重、运行库或业务/App/数据库/角色，API16及离线默认保持；未实施复杂自动判页/区域OCR。实例/3个临时OSS已清理，结果与默认失败、全部阶段/资源采样导出，长期GPU disabled。见[CUDA验收](acceptance/xberg-cuda-trial.md)。

## Xberg 4核全文325页（2026-11-12，已完成）

同一325页PDF完整输入，4vCPU/16GiB/0GPU，北京H、NoSpot、固定Xberg1.3.9镜像。成功请求890.026秒（14分50秒），325页均非空、197,589字符、97个表格对象，顶层OCR页失败记录0。257页请求OCR、68页文本层，结果缓存关闭。

首轮触发默认600秒内部超时，无正文；通过官方extraction_timeout_secs=3000在原实例完成重试。成功轮14分50秒，创建到导出28分18秒含失败/诊断/重试；CPU均值89.69%（3.59核）、RSS采样峰值4.159GiB。7条警告含5页缺字形，不能把325页输出当逐字无漏。实例/3个临时OSS对象已清理，源文件保留；原始JSON、MD、表格及两轮逐秒指标导出。无业务/App/数据库/角色变化，GPU disabled。见[全文验收](acceptance/xberg-full-trial.md)。

## Xberg按页OCR与4/8核对照（2026-11-11，已完成）

固定1.3.9镜像、同源20页和Paddle默认参数，使用官方force_ocr_pages与4/8线程预算；判页规则由本地测试侧提前固定为3/4/15/19/20页。结果缓存关闭。4核全页热请求38.804秒，选择性均值18.430秒；8核选择性均值10.477秒，组合减少73.00%。4次选择性Markdown逐字一致，20页/10,399字符/2表格，目录页码及证书关键字保留。

混合响应缺逐页backend，仍有水印/错字与语言检查警告，不宣称全量准确或生产自动分流已实现。两台实例/3个临时OSS对象清理确认，完整阶段与逐秒CPU/RSS已导出；没有Xberg核心/业务/App/数据库/运行角色变更，长期GPU仍disabled。详见[对照验收](acceptance/xberg-optimization-trial.md)。

## Xberg 1.3.9 前20页测试（2026-11-11，已完成）

同源前20页在北京H的4vCPU/16GiB CPU ECI完成中文Paddle OCR；修正镜像预热/运行缓存路径后，首次41.763秒、同进程第二次41.104秒，HTTP200、20页、10,870字符、2表格，正文/表格一致。默认0.148秒只取文本层，漏证书图中文字；强制OCR补出证书编号/公司，却丢目录309/310/315并保留水印噪声，不能作为等质量替换结论。

创建到ID0.754秒、首次健康47.614秒、拉镜像32.964秒；四核折算CPU均值约87%，进程VmHWM1480.4MiB。原始缓存OCR等待195.067秒取消的失败也已保留。结果/逐秒指标已导出；实例及7个临时OSS对象清理确认，源文件保留。仅本地测试材料/docs，未改业务/App/数据库/角色，长期GPU仍disabled。详见[验收记录](acceptance/xberg-trial.md)。

## 新OCR标签镜像前10页对照（2026-11-11，已完成）

用户选同一PDF前10页，逐页144DPI像素与原文件一致。新标签`t4-fp16-ocr-20261111T111715Z`在相同北京H/第三档/单T4默认命令启动，HTTP200/complete、10/10页、0issues，正文7184字符及1图片完整取回。请求后服务/模型仍健康；GPU精确ID/标签双查0，临时样本及归档HEAD404，源文件保留。

镜像拉取305.130秒、容器启动到模型健康25.032秒、HTTP149.143秒；5批合计147.383秒，对照旧149.078秒差-1.137%，未见明显提速。HTTP VLM代码逐字节一致，新增light_ocr未接入该路径；8页Markdown相同，2页仅标题层级不同。逐秒GPU/CPU/完整版本及CSV已导出，详见[验收记录](acceptance/gpu-parse-ocr-trial.md)。业务源码/角色/数据库/App不变，长期GPU仍disabled；本轮未额外跑无关全量测试。

## huahuo-parse 单 T4 解析与性能导出（2026-11-11，已收尾）

按用户要求提前停止，已导出《电子标书.pdf》第1—78页/325页，HTTP200/partial；190,663字符Markdown、27图片、原始响应与坐标全部取回并核验。247个未处理页错误为人工终止产生，另有第33页1条跨页表格待复核，不作为完整全文验收。北京H/第三档/单T4实际CUDA、Transformers FP16、batch2通过；当前与此前试验实例均已释放，独立ID/标签复核0，临时OSS对象删除，源文件保留。

性能报告及CSV/JSON已导出：ID1.236秒、拉镜像305.387秒、模型健康观测23.017秒；正常38批/76页P50=19.071秒、P95=226.853秒，密集采样窗口GPU均值约66%、显存峰值3.85GiB。人工暂停及在途收尾不混入基准；原控制脚本恢复后EPIPE失败保留，独立导出成功与清理分别有证据。SDK大参数POST修复后105项GPU单测、全量306项unit/contract及Typecheck/Lint/Build通过；无业务角色/数据库/卷/App变更，长期GPU仍disabled、持久Task/Worker未接入。完整边界见[验收记录](acceptance/gpu-parse-trial.md)。

## 阿里云 RAM 配置统一（2026-11-11）

- 按用户要求，OSS 与 ECI 的 AK 鉴权只读取 `ALIYUN_RAM_ACCESS_KEY_ID`、`ALIYUN_RAM_ACCESS_KEY_SECRET`。删除旧 OSS 专用变量，缺少共享变量时直接报对应配置错误，不保留别名回退；各服务地域/Endpoint/Bucket 独立保留。
- 根 `.env`、历史本机 `.env.compose.local` 已删除/改名重复的 AK 项，原密钥值与其他设置保持；各保留一组共享 RAM 变量、0600。六份环境示例和 Compose 同步；另删除 `.env.compose.local.example` 重复的 `APP_TOKEN_SECRET`，保留原有效值。独立 GPU 文件不再定义第二组 AK，仍 disabled。
- 新增 5 项配置回归，验证 API/Worker 与 ECI 身份一致、旧别名不能替代缺失字段、不使用阿里云客户端的角色无新增要求。全量 305 项 unit/contract、Typecheck、Lint、Build 和 Compose 离线渲染校验通过；六示例/本地文件无重复赋值，Compose 仅 API/Worker 接收共享 AK。未调用真实云服务、重建运行容器或变更数据库/App；运行服务须下次构建重建后采用新命名。App HEAD/两个任务文件哈希复核一致。

## ECI GPU 抢占式实例底层模块（2026-11-11）

- 用户再次授权实际计时：本轮仅创建 `eci-2zed5m58u9c04n1qumjw` 一台，北京 H / 第 4 档，单 GPU；本地流程至 ID 1.797 秒、至首次 Running/Ready 31.785 秒，自动观察后释放，独立 ID/分配标签复查均为 0。开始拉镜像前约 27.8 秒，拉镜像开始至容器开始约 1 秒；具体 Pulled 事件采集缺失，不能把这 1 秒精确拆分。初始化缺字段已实际自动等待恢复。104 项 GPU 单测和后端编译通过，计时脚本另有 5 个传输替身场景；配置仍 disabled，未改业务模块、运行角色、数据库或 App。详见 [第二次计时验收](acceptance/gpu-spot-timing.md)。以下为首次试验及此前阶段记录。

- 用户明确授权一次真实试申请，唯一实例 `eci-2ze6q98onn7zdlqs0moj` 分配到北京 H、第 4 档 `ecs.gn6i-c24g1.6xlarge`，单 GPU、Running/Ready；验证后已释放，独立 ID/分配标签复查均为 0。试验单独限时 900 秒，仅一份创建请求，恢复只查询和释放已保存实例，没有再次创建。详见 [真实试验验收](acceptance/gpu-spot-trial.md)。
- 启动期原适配器曾将网络元数据问题报为 fatal，阻止初次观察/清理；保留失败记录，以同一实例恢复完成。现已区分初始化缺字段（transient 等待）与真实 VPC/标签错配（拒绝），不放宽授权。104 项 GPU 单测、全量 300 项 unit/contract、Typecheck/Lint/Build/diff 通过；一次性脚本另有 5 个传输替身场景。未测 CUDA/模型计算；Task/Worker 仍未接入，配置仍 disabled，业务容器/数据库/App 未改。以下为试申请前的配置与首版阶段记录。

- 北京 T4 配置细化：用户指定单卡与四档优先级 `gn6i-c4g1.xlarge → gn6i-c8g1.2xlarge → gn6i-c16g1.4xlarge → gn6i-c24g1.6xlarge`。复用 ECI 官方按顺序多规格重试，同一申请携带三个交换机、库存最优调度，目标一台，不发三份并行创建。Nginx 启动验证镜像及私有资源 ID 存在本地 `.env.gpu-spot`。按最新授权直接使用根 `.env` 的 `ALIYUN_RAM_ACCESS_KEY_ID/SECRET`，不复制或回显密钥。新增必填目标 VPC、申请前只读网络归属校验、返回实例 VPC 复核和 `pnpm gpu:preflight`，并补 `OperationDenied.NoStock` 重试分类。
- 真实只读预检退出 0：交换机为北京 H/L/F，可用 IP 当时为 4090/4088/4087，三者与安全组均属于目标 VPC；证据 `.local/gpu-spot/preflight.json`。95 项 GPU 单测、全量 291 项 unit/contract、Typecheck/Lint/Build/diff 通过。开关仍 disabled，没有 GPU 创建/删除、数据库迁移、容器重建或付费任务；GPU 库存/镜像运行/计算/ECI 写权限及 Task/Worker 仍待后续验收。以下首版验证保留其原范围。

- 用户指定的基础设施增量；默认 `SpotAsPriceGo` 跟随市场价，支持多 GPU 规格/交换机、有限退避、幂等检查点、状态/回收事件和归属核验后的释放。同步缺货与异步 `ScheduleFailed + NoStock` 均可重试；未知提交保留 token，运行中任务被回收不自动重做。
- `src/integrations/gpu-spot/` 使用锁定的官方 ECI SDK，独立 `.env.gpu-spot.example` 默认关闭。尚未注册 Task/Worker、长期调度或 HTTP 路由；检查点由后续所属任务持久化接入，不建内存任务账本。
- 83 项新增 Mock/SDK 单测、全量 279 项 unit/contract，以及 Typecheck、Lint、Build、diff 检查通过。无真实阿里云调用、GPU 申请、数据库迁移或容器重建；App 只读核对。语义、证据和下一验收点见 [GPU 运行手册](runbooks/gpu-spot.md)。本轮停在底层模块验收，不推进其它 Pxx 阶段。

## 知识库双模式与 BGE-M3（2026-11-10）

- 当前代码统一为真实 Note 混合检索与资料纯关键词检索。四张 PG 表为 `kb_note_hybrid_builds/chunks`、`kb_document_keyword_builds/chunks`，只保存处理、哈希、坐标及 Milvus 点 ID；完整正文仍由所属业务保存，分段正文写对应 Milvus 集合。
- Note 保存接原 Task/Outbox/Worker，BGE-M3 1024/profile `bge-m3-1024` 与固定 SHA 的官方 tokenizer 已同步到实际 `.env`、示例、Compose、代码及镜像。资料≤2000码点/零重叠，Note≤500码点/同章节约50字重叠；无独立章节 Parent 表。资料及纯 keyword 路径模型/tokenizer/Rerank 调用为零。
- 删除旧分路 Chunk 表、视图、Note PG 全文召回、旧 Qwen/集合默认值和被取代的索引实现，不双写、不兼容回读。App `part=raw`、整篇 `revisionId` 与 `partRevisionId` 的精确读取契约已经真实 HTTP 测试；该阶段曾使用用户 JWT + 方向 Service Key；现已移除，当前内部入口使用可信身份头，见[内部协定](runbooks/internal-services.md)。
- Typecheck、Lint、Build、196项 unit/contract、117项独立 PG/Redis/Milvus integration、Compose 与 diff 检查通过。真实 BGE tokenizer，确定性模型替身，未调用付费模型。全部6份环境变量示例及规范示例统一；新增配置一致性与中文无空格句界测试。镜像 `huahuo-server:kb-search-dev` 构建成功，关键产物哈希一致。
- 现有云 Milvus `default` 内两个新空集合已真实创建/加载/验证：`huahuo_kb_keyword_chunks` 只有BM25稀疏索引，`huahuo_kb_note_hybrid_chunks` 同行BM25+1024维Dense；Strong ready计数均0。已通过实际执行审批定向删除旧 `huahuo_chunks`、`huahuo_manual_text`，保留database和实例。
- 用户明确允许忽略其它开发部署并直接清理后，实际执行审批通过，RDS `huahuo` 按唯一基线重置为58张表、0外键，两个旧归档Schema已删除；1个管理员账号及凭据保留。四角色已切换 `huahuo-server:kb-search-dev` 且healthy，API/Admin readiness200，migrate `applied=[]/current=1`。实际四角色配置BGE/1024一致，API容器新集合连接通过，PG/Milvus一致性计数0/0无残留。详见 [本轮验收](acceptance/knowledge-base.md)；未操作另一部署的运行包。

以下为历史阶段证据；旧模型、集合、表、迁移链及切分参数不再是当前代码的运行契约。

## Note 混合检索 50 并发实测（2026-11-08）

- 使用已生效的 Milvus 闸门/SDK 池上限 50，HTTP 也设为 50 并发；82 字/1 块、5 万字/175 块各预热 100 次后，分别执行 100 次不同查询。200 次正式请求全部 HTTP200、目标命中100%、查询失败0%，两组 Milvus 实际峰值均49，无预热后连接/集合冷初始化。
- 短 API P50/P95=3,214.77/4,723.16ms、吞吐8.75req/s、重排回退32%；长=6,247.22/11,530.69ms、吞吐6.34req/s、回退100%。较历史8并发吞吐增加但尾延迟上升，P95一秒目标仍未达成。
- 闸门等待P95<0.006ms；长Note的Milvus RPC/Embedding首字节P95为6,576.15/5,747.86ms，短Note业务PG池等待P95为1,660.83ms。正式Embedding全部200且无重试，每请求1次逻辑HybridSearch/12次业务SQL；完整分段、历史对照及统计边界见docs/runbooks/milvus.md和.local/note-hybrid-concurrency50-latency/。
- 本轮只调整诊断脚本范围和峰值观测，语法、ESLint、diff检查通过，未改业务配置和算法。3000实际服务两次smoke均200并命中，冷启动单列。后台长Note自动清理仍失败，已按本批待删除ID和完整归属限定补偿；强一致确认PG/向量无测试残留、会话撤销，失败任务与墓碑保留。标签提取的provider不可用也保留独立失败记录，均不伪装为查询故障或已修复。

## Milvus 应用并发上限 50（2026-11-08）

- 按要求将 `.env`、示例、Compose 和配置默认值中的通用/Note Milvus 并发统一设为 50；两项配置均校验为整数 1～50。继续使用原有单 Repository 闸门、32 个等待位置及连接/集合就绪缓存，无第二套限流路径。
- 安装的 SDK 2.6.17 默认 gRPC 客户端池 max=10；显式对齐到对应 Repository 的并发值，min 保持 2（上限为 1 时 min=1），连接按需增长。新增 50 个操作同时执行、第 51 个等待并被释放的 Mock 测试，以及池配置/边界测试。
- Typecheck、Lint、Docker 内 `pnpm build`、358 项 unit/contract、216 项独立临时 PostgreSQL/Redis/Milvus integration 通过。隔离集成不调用真实模型，不使用业务库。`docker compose config --quiet` 与 `git diff --check` 通过。
- 本机四角色已更新为 `huahuo-server:milvus-concurrency-dev`，均 healthy；四角色运行配置确认两项均为 50，API/Admin readiness 均 200。API 容器分别建立文件与 Note 的真实 Milvus 连接，SDK 池均 min=2/max=50；证据在 `.local/milvus-concurrency-50/`。未改数据库、Redis、云端配置或数据，未执行新的 50 并发真实模型压测；该上限为单进程、单 Repository 的应用上限，不是云服务全局上限。

## Note 混合检索 8 并发实测（2026-11-08）

- 入口请求从4翻倍到8，Milvus内部仍4、API池10、重排预算200ms；每组预热后100次不同查询。短P50/P95=1,857.31/2,426.12ms，长=2,283.87/5,555.47ms；均100%目标命中、0%失败，重排回退18%/100%。
- 吞吐为3.97/2.94req/s，较历史4并发提高；但gate P95为645.51/1,678.62ms，原生RPC P95为1,198.19/2,290.94ms，长Note尾延迟恶化。PG业务池P95约2.41/2.60ms、SDK本地P95<0.76ms，Embedding全HTTP200且无重试。P95一秒仍未达成。
- 只运行现有脚本参数，未改业务/部署配置。完整分段及4/8对照见docs/runbooks/milvus.md；数据在.local/note-hybrid-concurrency8-latency/。

## Note 混合检索 4 并发实测（2026-11-08）

- 请求并发由 2 提至 4，Note Milvus 内部上限保持已有的 4；每组并发预热8次，再测100个不同查询，topK=5、模型/召回配置及200ms重排预算不变。82字/1块 API P50/P95=1,574.25/2,473.41ms，5万字/175块=1,924.63/2,842.32ms；均100%命中、0%查询失败，重排回退10%/100%。
- 增补逐环节及子阶段计时：正式 Embedding 全部 HTTP200且无重试；每请求1个逻辑HybridSearch RPC，元信息RPC/冷建连/集合初始化均为0；Milvus gate P95<0.005ms、SDK本地P95<0.8ms、PG事务连接池等待P95<0.41ms。主体耗时在远端RPC、Embedding首字节与12次业务SQL往返，P95一秒目标仍未达到。Dense/BM25/RRF云端内部无法从客户端可靠分拆，计入同一个RPC。
- 只扩展诊断脚本，未改变默认检索模式或永久并发配置；脚本Lint/语法及92项相关单测通过。详细结果见 docs/runbooks/milvus.md 和 .local/note-hybrid-concurrency-latency/。

## Note 纯 BM25 实测（2026-11-08）

- mode=keyword，保持真实英文/mixed 两路 BM25、权限和 ready 校验；82 字/1 块及 50,000 字/175 块分别预热后双并发 100 次不同查询。短 P50/P95=837.14/1,205.82ms，长=1,095.86/1,390.01ms，均 100% 命中目标 Note、0% 查询失败。
- 正式查询和预热的 Embedding/Rerank 调用计数均为 0；每请求 2 次 SDK search，热连接/集合就绪冷初始化均为 0；PG 业务 SQL 为 8 次往返。P95 1 秒目标仍未达成，分段瓶颈为 BM25 RPC 和 PG 往返。
- 只扩展压测脚本，未改默认检索模式或业务检索实现。相关 89 项单测及脚本 Lint/语法检查通过；实际 3000 API 两次关键词 smoke 200。长样本准备的阶段失败由原 Worker 恢复，诊断脚本改为等待最终任务状态。完整统计与原始记录见 docs/runbooks/milvus.md 及 .local/note-bm25-latency/。

## Note 混合检索预算与实测（2026-11-08）

- 核对实际运行镜像已含 Note Milvus Repository/就绪缓存，直接复用；四组预热后均无新建连接或集合校验。
- 新增 `RAG_NOTE_RERANK_BUDGET_MS=200`，Note Dense/Hybrid 的远端重排超时、失败或无效响应按已经验证的 Milvus 顺序回退，取消 HTTP 等待，保留返回前的用户/Note/任务状态复核；记录实例级回退次数、分段及 Embedding 逐次尝试，不记录文本、凭据或向量。
- 同机 API 容器分别用 82 字/1 块与 50,000 字/175 块 Note 做前后对照：每组预热后双并发 100 次不同查询，共 400 次且失败保留。短 P50/P95 从 4.31/17.14 秒降至 2.10/4.25 秒，长从 6.26/32.26 秒降至 2.18/3.90 秒；命中率从 99%/87% 至 100%/100%，失败率从 1%/13% 至 0%/0%，优化后重排回退率为 77%/100%。
- 1 秒 P95 目标未达成；剩余主要是 Milvus RPC、Embedding 首字节长尾及 12 次 PostgreSQL 网络往返。端点、模型、请求和凭据一致，未复现容器固定数秒的 Embedding 中位数；系统代理/虚拟 DNS 仍在链路内，未修改 VPN。
- Typecheck、Lint、Build、354 项 unit/contract 和 216 项隔离真实 PG/Redis/Milvus integration 通过。实际 3000 API 两次 smoke 200；运行 API 使用 note-hybrid-budget-dev，其他角色未重建。详细指标、统计口径、真实/Mock边界及复现命令见 docs/runbooks/milvus.md。

## 测试服务器后端维护（2026-11-07 至 2026-11-14）

- Milvus 已确认连接内网 `172.18.102.95:19530`；按授权清除失效的 `grpc_proxy` 并补齐现有路径缺失的 tokenizer 文件，测试数据及临时探针已清理。
- 项目容器于 2026-11-10 按用户要求整体停止；2026-11-14 确认仍停止。当时仅整理文档、删除首次签发模板和性能报告，未改动运行配置或恢复服务。

## Note 块级增量索引（2026-11-07）

- 云开发库 `huahuo` 已按新基线初始化。旧 `public` 归档到 `initialization_backup_20261107_note_delta`，核对 58 张表、406 行及表 OID 一致。新 `public` 有 59 张表，物理外键为 0，迁移重放为 `applied=[]/current=1`。四个后端角色使用 `huahuo-server:note-delta-init` 且均 healthy，API/Admin 就绪接口均为 HTTP 200。
- 保存 Note 正文后沿用现有任务入口。Worker 对照当前索引正文和旧 UTF-16 切点，先撤下失效点，再逐批写入变化块。从保存事务提交起，检索暂停召回这条 Note，直到最新入库任务完成且当前块全部为 `ready`。召回与重排返回后按现有任务 ID 复核，防止在途查询混入旧结果。
- PostgreSQL 基线维护当前块和重试需要的任务数据，Note 不再整篇发布索引版本。Flutter 的手动 Note 保存仍走既有 Note 接口。
- 验证通过 329 项单元和契约测试及 135 项隔离 PostgreSQL/Redis 集成测试。块内删半、跨块修改、大改回退均检查了模拟 Milvus 写入和删除清单，未变化块没有写入。
- 开发环境已启用 `MANUAL_TEXT_ENABLED=true`。使用真实 Embedding 和 Milvus `default.huahuo_manual_text` 实测临时 Note。首次写入 3 块，编辑其中 2 块后只新增 2 个点并删除 2 个失效点，未改块保留原 ID 且写入次数为 0。该轮测试发生在整条 Note 暂停召回规则实施之前。完工后强一致读取核对了 3 个点，测试 Note 已删除，Milvus 复查无测试点残留。
- Note 的纯英文关键词查询现在并行使用英文与 Jieba 分词，Jieba 查询限定为中文和中英混合块。两路沿用授权范围及 `ready` 块限制，按块 ID 去重并保留最高 BM25 分数。存量索引可直接使用。
- 在开发 Milvus `default.huahuo_manual_text` 用自动入库的临时 Note 复测。仅用英文分词时 `granitefable` 漏召回，修复后的 `keyword` 模式用同一输入命中 `# 第二节 / Search token: granitefable.`。实测关闭重排并断言检索未使用 Embedding。删除测试 Note 后强一致复查无向量残留。类型检查、Lint、330 项单元与契约测试通过。四个本机后端角色已切换到 `huahuo-server:note-bm25`，健康检查通过。


- Note 编辑矩阵覆盖局部编辑、Markdown、差分回退和保存时序。断言 UTF-16 切片、核心区间、逻辑块与物理点、Embedding 调用和实际写删 ID。Worker 保留 Note 锁直到超时写请求结束。Note 行锁内保证入库任务时间顺序，防止时钟回拨选中旧任务。沿用既有字段和表。
- 类型检查、Lint、Build、341 项单元与契约测试及 215 项隔离集成测试通过。五组真实 Milvus 用例覆盖半删、跨块替换、大改回退、清空恢复和 S09。S09 在第一批点已可从 Milvus 读取时确认 Dense、BM25、Hybrid 都返回空，完成后再验证三种检索。真实 Milvus 使用确定性测试向量，并强一致读取物理点核对 PostgreSQL 当前块。重试和迟到写入由故障注入控制。

### 开发环境实测与性能调整（2026-11-07）

- 本机开发容器运行 `huahuo-server:note-perf-dev`，使用云开发库和 `default.huahuo_manual_text`。已通过实际 API 验证 S09。分两批更新三个块中的两个，第一批已写 Milvus 而第二批仍待处理时，Dense、BM25 和 Hybrid 均返回空。完成后召回新正文，未变点沿用原 ID，写入与删除次数均为零。
- PostgreSQL 改为单次批量持久化块计划，保留同一事务内的任务校验和差分逻辑。5 万码点样本在旧镜像中首轮执行超过 15 秒租约，任务在第二次领取后成功。优化后以下三例均一次成功，差分和切块耗时约 98 至 131 毫秒。
  - 首次写入 217 点，保存到就绪从 76.9 秒降到 49.4 秒。
  - 局部编辑保留 216 点，写入一个点并删除一个旧点，保存到就绪从 36.3 秒降到 11.1 秒。
  - 大改触发回退，复用 167 点、写入 26 点、清理 50 点，保存到就绪从 47.7 秒降到 19.2 秒。
  - 基线连续保存出现一次 HTTP 500，日志仅记录通用错误码。优化后同一场景连存三次均成功，前两次索引任务被最后一次覆盖。从首次提交到核对最终 PostgreSQL 和 Milvus 一致约 20.3 秒。
- Note 检索复用配置目标的 Milvus 连接及集合就绪检查。同一笔记在开发环境交替测试旧连接方式与复用方式，查询服务关闭重排。单请求 8 次，中位数从 4.87 秒降到 0.75 秒。四并发各 12 次，P95 从 7.18 秒降到 4.52 秒。
- 实际 API 保留开发重排配置。71 码点样本四并发关键词各测 12 次，P50 从 6.17 秒降到 3.24 秒，P95 从 9.37 秒降到 8.48 秒。双并发混合检索各测 4 次，样本 P95 从 15.94 秒降到 5.58 秒。短笔记局部更新单次实测约 11 至 12 秒。5 万码点样本四并发关键词 12 次，实际 API P95 为 5.63 秒，双并发混合检索 4 次的样本 P95 为 10.82 秒。以上为开发样本，包含网络与远端服务耗时。测试 Note 已删除，Milvus 已核对无残留。

- 最终回归发现应用时钟落后时，Worker 完成任务可能接受已过期的租约。完成操作在持有任务行锁后用 PostgreSQL 的时钟判断租约，并用应用时钟落后 60 秒的用例验证。类型检查、Lint、342 项单元与契约测试及 215 项隔离集成测试通过。

- 核对桌面端和手机端的工作区关键词搜索，两端调用同一个 PostgreSQL 搜索接口。此前 8.48 秒的 P95 来自 Note RAG API，含远端重排。对同一份 71 码点中英混合样本，四并发各 12 次，调整前工作区 API P95 为 0.60 秒，Note RAG API P95 为 2.95 秒。
- 服务层拆分耗时发现 Note 的英文与 Jieba 两路查询共享同一 Milvus 并发限制。四并发对照中，关闭重排时并发上限 2、4、8 的 P95 分别为 3.37、1.81、2.20 秒。Note 默认上限调整为 4，显式关键词模式按 BM25 分数返回。Dense 和 Hybrid 按配置执行重排，多 Note 查询仍在返回前复核当前任务。
- 四个本机开发容器切换到 `huahuo-server:note-keyword-fast-dev` 并通过健康检查。相同条件下实际工作区 API 的 P50/P95 为 0.33/0.62 秒，Note RAG API 为 1.78/2.19 秒。每个请求均命中测试笔记，Note 关键词响应没有重排分数。延迟仅覆盖已入库后的 API 请求，样本为四并发各 12 次。测试笔记已删除且 Milvus 无测试点残留。类型检查、Lint、Build、343 项单元和契约测试、215 项独立 PostgreSQL/Redis/Milvus 集成测试通过，其中 S09 验证三种检索均跳过同步中的 Note。

- 混合搜索分段实测使用 `note-keyword-fast-dev` 的同配置 HTTP API，真实调用开发 Embedding、Milvus 与远端重排。两组均为双并发各 12 次，两个会话使用同一用户，固定搜索已入库的单条 Note，查询 `granitefable`，`topK=5`。71 码点、3 块样本 API P50/P95 为 1.92/3.55 秒，5 万码点、217 块样本为 3.60/5.44 秒。实际运行中的 API 另对短样本双并发 4 次，P50/P95 为 2.27/3.33 秒。所有请求都命中测试词，确认使用了重排。
- 短 Note 与长 Note 的各段 P50（毫秒）依次为鉴权 50/47、PostgreSQL 读取可检索块 184/231、查询 Embedding 154/160、Milvus 混合召回 851/1835、PostgreSQL 取原文 198/228、远端重排 141/399、PostgreSQL 最终复核 197/185。每次搜索的三段 PostgreSQL 事务共 12 条 SQL 往返，另有鉴权更新。远端重排输入为 3/20 个候选块。Milvus 连接已预热，SDK 调用前 P95 为 0.7/1.4 毫秒。短样本最慢请求的远端重排为 1.50 秒，长样本最慢请求的 Milvus 调用为 4.00 秒。Milvus 计时含客户端和网络，缺少对应的云端执行计时。测试 Note 已删除，强一致读取确认无测试点残留。

- 纯语义与混合搜索用同一配置 HTTP API 交替实测，复用 71 码点和 5 万码点两种测试正文、`granitefable` 查询及 `topK=5`。两种模式分别双并发各 12 次，均命中测试词，均调用远端重排。短样本纯语义/混合的 API P50 为 1.97/1.88 秒，P95 为 3.10/3.94 秒，Milvus P50 为 0.64/0.93 秒。长样本的 API P50 为 2.75/3.34 秒，P95 为 6.22/4.60 秒，Milvus P50 为 1.46/1.79 秒。长样本纯语义的最慢请求在 Milvus 客户端调用内耗时 4.96 秒，包含网络与服务端处理。每组 P95 对应组内最慢请求。已删除两条测试 Note 并验证 Milvus 无残留。

- 在开发容器固定同一个查询向量和 217 个已就绪块，双并发每组 12 次直接计时 Milvus。预热后每次只有一次 `Search` RPC，无重试，SDK 本地开销低于 1 毫秒。`GetVersion` P50/P95 为 430/806 毫秒。现有查询和同一过滤条件的模板写法 P50/P95 分别为 1.07/2.08 秒和 1.02/1.55 秒，12 次的前 20 个块 ID 集合均相同。该轮实际一致性均为 `Bounded`。
- SDK 2.6.17 构造搜索请求时用 `||` 处理一致性。`ConsistencyLevelEnum.Strong` 的值为 0，当前 Note 集合默认 `Bounded`，因此现有搜索实际发送 `Bounded`。第二轮核对实际 RPC 参数后，当前写法与显式 `Strong` 的 P50/P95 为 1.20/1.44 秒和 1.48/3.49 秒，各 12 次，前 20 个块 ID 集合相同。结果仅覆盖已就绪的测试 Note，不能验证有界一致下刚写入的数据何时可见。两个测试 Note 均已清理且 Milvus 无残留。计时包含网络和服务端，未能读取对应时段云端监控。

## 独立 TextIngestionJob 实施（2026-11-07）

- 新增 `text_ingestion_jobs` 与 `text_ingestion_chunks`，核心 DTO 使用六种字符串来源与九个已确认字段；没有业务版本号，只有手动输入可以修改原文。独立导入记录不伪造 Note，Chunk `parent_id` 直接指向整篇记录。
- 任务执行复用原 Task/Outbox/Worker，所有新来源在文本产出后共用 LangChain、tokenizer、Embedding、Milvus 核心。文件下载和图文预处理已抽成单份能力，原文件 Worker 同用；未接通的爬虫、独立 OCR、ASR 明确不可用。
- 增加 JWT 用户级创建、详情、列表、编辑和失败重试接口。更新通过任务指针和租约 fencing 防止晚到覆盖；新索引完全成功后才发布并清理旧目标。既有 RAG 查询通过 `sourceType=text` 检索独立记录。
- Typecheck、Lint、Build、317 项单元/契约测试和132项隔离真实 PG/Redis 集成测试通过。真实 RDS 原地添加新表、权限，完整目录比对和原记录摘要通过，当前58张表、0外键；四角色与API/Admin readiness健康。未调用真实付费模型，未修改App、凭据、OSS或Milvus数据。
- 接口示例、来源实际能力、恢复策略、真实/Mock证据和环境边界见 `docs/runbooks/text-ingestion.md`。

当前实现以唯一 `migrations/0001_initial_schema.sql` 为初始化基线；旧迁移链、旧用户表别名及数据回填兼容路径已移除。

## 统一用户与认证

- `public.users` 为App、Web、API共用账号主表，`user_identities`保存身份HMAC及脱敏值。
- 手机号登录采用 `purpose: sign_in`，登录必须提供 `clientType/clientId`；不接受旧参数别名。
- 会话使用精确JWT jti/hash绑定，停用或删除账号拒绝登录、访问和刷新；Refresh原子轮换且不超过会话绝对期限。
- Ed25519/EdDSA、JWKS和方向Service Key契约保持；email/OAuth、其它OTP用途和user_api_keys目前仅数据库基础。
- 关系使用普通ID和索引，物理外键为0；用户和工作区归属由业务层校验。
- Readiness精确匹配当前基线checksum，旧库不能因迁移号更大而误报ready。

## 原huahuo数据库实际启用（2026-11-05）

数据库名称及连接保持`huahuo`，没有新建其他数据库。不可逆清库操作曾被自动审批拒绝且未执行；随后获准执行完整保留数据的同库归档方案。

旧public整体归档至`initialization_backup`，58张表4149行的OID、存储标识及内容摘要保持不变；旧视图内容在封存前核验一致。归档列/表/序列/函数权限先撤、Schema权限最后撤，4个运行角色无归档USAGE/CREATE；管理员保留显式恢复权限的能力，归档不进入任何业务读取或兼容路径。

新public按原样0001建立，用户/会话/业务Chunk为空，物理外键全库0；迁移重放`applied=[]`、current1。控制台账号凭据保留策略未创建默认账号，原表本身为空。DB账号、密码、JWT私钥和服务Key未更改。

实际RDS不存在单独huahuo_migrator，初始化和重放沿用已配置的huahuo_admin。第一次数据保留事务因脚本预设migrator存在而自动回滚，确认原Schema/数据未变并恢复服务后，按实际角色配置完成切换；没有创建角色或篡改授权绕过。

## 验收及运行

Typecheck、Lint、Build、27文件229项unit/contract、10文件115项隔离PG/Redis integration通过。另有6项真实PG归档安全实验，覆盖非superuser DB owner、namespace与行保留、ACL封存、函数搜索路径、正常重放及失败整体回滚。

四个独立运行角色均使用最新huahuo-server:dev并healthy；API容器实际连接huahuo、基线checksum匹配、PostgreSQL/Redis均true，API/Admin readiness200，JWKS为EdDSA/Ed25519 server-current。API/Admin只绑定回环3000/3001。

本轮没有调用真实短信、Embedding或Rerank模型，没有清理共享OSS或Milvus；现有向量样本不等于新业务入库验收。App保持只读，客户端需适配新的认证Payload并重新登录。真实记录位于忽略提交的`.local/huahuo-unified-cutover/`。

## Note 与知识库文档的目录读取（2026-11-05）

- Note 与知识库文档复用 Markdown 结构解析，TOC 按入库版本保存。带用户 JWT 的详情返回嵌套目录，`/sections/{sectionId}` 返回精确原文。文件从对应的 canonical 对象读取字节范围，Note 从 PostgreSQL 正文快照读取。Flutter 现有 Note raw Markdown 写入路径继续驱动自动入库。
- 新索引正文以 300 字为 Note 切分目标，找不到合适断点时允许延长，硬上限为 Note 500、知识库文档 2,000 个 Unicode 码点，包含重叠。共享 splitter 与唯一初始化 SQL 均执行上限，章节坐标保持 UTF-16。既有环境切换到本版前使用更新后的初始化基线。
- Typecheck、Lint、Build、235 项单元/契约测试和 117 项隔离 PostgreSQL/Redis 集成测试通过。集成测试使用 Mock 解析与向量服务，并从本地对象存储验证精确节选。业务库与共享 Milvus、OSS 未参与本次验证。
- Note 调整为 300 字目标、500 字硬上限后，Typecheck、Lint、244 项单元/契约测试及 11 项 Note 入库集成测试通过。全量集成另有 2 项文件图片诊断用例触发已有的图片唯一约束。

## 数据库审计修复与真实 RDS 同步（2026-11-05）

- 清理 `upload_parts`、`resource_delete_requests`、`task_requests` 及运行调用，幂等统一到通用加密实现。删除两个重复普通索引、无消费的 CSRF hash 和调度短事务租约字段。保留普通 Note 搜索、业务游标、文档/笔记分离及有真实职责的关系表。
- 图片诊断改为文档级单份 manifest，完整保留未绑定 OCR；资产事务成功后才发布正文检查点。修正此前导致两项集成失败的图片唯一约束：稳定来源路径独立，允许共用相同图片对象，不修改解析器或切分算法。
- 同步此前工作区 TOC 与长度约束到原阿里云 RDS `huahuo`。隔离 PostgreSQL 演练及真实目录比较均证明修复结构等于唯一新基线；非空表保护、保留记录摘要和封存归档不变核验通过。没有清库、数据回填兼容分支、凭据更新或新迁移历史。
- 当前 `public` 56 张表、1 个 View、179 个索引，外键为 0。迁移重放 applied=[]/current=1；源码、镜像、RDS checksum 一致。四个独立角色 healthy，API/Admin readiness200。
- 最终 Typecheck、Lint、Build、29 文件244项单元/契约测试和11文件125项隔离真实 PG/Redis 集成测试通过；真实模型/解析/向量服务未调用。App上传及资源删除客户端只读核对，未修改。证据与保留边界见 `docs/runbooks/database-cleanup.md`。

## Admin 示例工作台（2026-11-06）

- `admin-ui/` 使用 Tailwind CSS 和 Ant Design，工作台展示四条明确标注的示例记录。`pnpm dev:admin-ui` 仅在本机回环地址运行独立预览。常规构建的页面由 Admin 服务在 `/admin` 提供，同源复用现有会话、登录和退出 API。
- Typecheck、Lint、Build 和 244 项单元/契约测试通过。浏览器核对桌面与窄屏布局，并用模拟存储验证错误密码提示、登录、刷新恢复会话和退出。此次验证使用本地预览与隔离测试服务。
- App 只读参照 `20f61b7` 的 `Flutter/packages/huahuo_api/lib/src/api/endpoint_catalog.dart`，其中 `/api/v1/auth/login` 是 App 登录契约。本次页面只使用 `/admin/api/v1`，P14 业务页面与真实业务数据接入待定。
- 本机 `3001` 原容器没有前端产物。Docker 镜像构建并通过离线页面校验后，仅重建 `admin` 容器。就绪检查通过，浏览器打开 `/admin` 显示登录页，HTML、CSS 和 JS 返回 `200`，无会话调用 `/admin/api/v1/me` 返回 `401`。
- 工作台改用浅色主题。侧栏收起为图标栏并记住浏览器偏好，概况和示例记录各自可折叠。Typecheck、Lint、Build 和 244 项单元与契约测试通过。浏览器验证折叠、刷新恢复与 390 像素宽布局，本机 `3001` 已更新并加载新页面。

- 本轮 Note 性能验收的合成数据已清理：PostgreSQL 测试 Chunk=0，Milvus Strong 测试点=0；测试会话撤销，保留合成墓碑及失败任务历史。一次清理任务失败后使用原删除流程和待删除 ID 恢复成功，未改清理业务、清库或调整凭据。完整原始性能失败记录保留于 `.local/note-search-latency/`。

- BM25 本轮合成数据清理遇到后台失败，已按持久的 175 个待删除 ID 和完整归属条件执行定界补偿；强一致确认后清理测试索引状态、撤销会话，失败任务与墓碑保留。后台自动清理异常仍需单独修复，未在性能测试中掩盖。

- 4并发混合测试的真实3000端口补充smoke均200。已知自动清理异常本轮再次出现，保留失败任务并对测试fixture使用完整归属和持久待删除ID补偿；没有修改业务Worker或掩盖失败。最终强一致核验见 .local/note-hybrid-concurrency-latency/final-verification.json。

- 8并发批次实际3000端口的两次单请求smoke均200并命中。既有自动清理异常再次发生，长Note的175个持久待删除ID仅在完整归属范围内补偿，失败历史保留；本轮未修复后台业务。最终数据/会话核验见.local/note-hybrid-concurrency8-latency/final-verification.json。


## 发布清单与 test 来源恢复（已发布）

增加 PR 上线清单与 ENV 值断言，恢复 main 控制/test 业务。main 直接发布尝试在预检被宿主配置检查阻止，未换容器；测试实际基准保留0771fd5，正式生产未初始化。验证与交付见 docs/acceptance/release-config-checklist.md。

真实 test 发布 Action 43725571994 五阶段通过，OK，无到期强退；四角色5b844ba健康、保留上一成功0771fd5与数据卷。正式生产未部署。详见 docs/acceptance/release-config-checklist.md。


## v0.3.0 录音卡会员兑换（本地验收）

超级管理员可在后台按填写的数量和天数批量生成 12 位随机兑换码，并查看分页列表和核销状态。登录账号按登记天数兑换，每码核销一次。增量迁移 0028、0029 切换发放记录和兑换码表，0030 补充后台权限与列表索引。代码已在本地实现，App 独立输入入口和测试环境发布待接入。 [接口与验收](acceptance/recorder-membership-redemption.md)

## 原生 test 自动发布与 main 准备（候选）

收敛为原生Auto-merge与workflow_run，保留现有五阶段和安全门禁；main自动生成准确候选摘要，生产未接入。移除临时总控脚本，细节与验证见 docs/acceptance/native-release-flow.md。

## 资产图谱实体与概念重构（2026-12-17，本地候选）

已采用纲要和纯图片解读分别登记有效来源。图谱通过 PostgreSQL 索引读取实体、概念和主动推荐，复判可独立更换。六类导入原件排除，双向选择合并成单线，Flutter 使用局部独立游标与可见连线半径。用户确认不补算旧任务。

复核现有图片不可替换规则后，去掉图谱专属的原图指纹和边身份字段。迁移只保存账号、来源版本、实体概念引用及主动推荐。简化版 7 项隔离集成用例通过，包括单图多图解读建图、原图不可替换及万级局部窗口。后者本地首次概览 136 毫秒，后续概览 P95 11 毫秒，一跳后续 P95 4 毫秒。

Server 基线为实际 test 发布 `2c6214e`，Agent 为 `b7161c6`，Flutter 为 `e7389c9`。类型检查、Server 28 项定向单测、4 项隔离图谱集成场景、Agent 图谱接口与框架边界测试、Flutter 8 项图谱测试通过。隔离迁移从 61 升至 62，重放无待执行项，实测旧图谱待办与租约结束、普通业务事件保留。合成账号含 10,000 篇笔记、110 份排除文件和一个 5,000 入边节点，三次本机首次概览 197–229 毫秒，后续概览 P95 24 毫秒，一跳后续 P95 8–10 毫秒。该数据为本机回环 API 的有限样本，冷启动仍需线上验证。未调用真实模型、未部署共享环境。切换步骤见 [资产图谱](runbooks/asset-graph.md)。

## 资产图谱读写并发优化（2026-12-17，本地候选）

基于 Server test `9e8e32d`。图谱读取在数据库连接池之前准入，跳过无关的运行配置读取，将概览种子与补充邻居、一跳中心与邻居分别并入单次图谱查询。事务仍校验当前会话、账号及有效资产，拓扑结构和独立游标沿用现有契约，过载返回可重试 503。

建图一次领取后连续抽取与复判，保留抽取中间结果供退避恢复。租约过期的未完成任务可以重新领取，发布关系与回执结束共同提交。全局并发可由 `ASSET_GRAPH_CONCURRENCY` 调整，默认 2，单账号仍串行。无效复判独立限次，超时、限流和临时失败持续退避。候选召回使用有界超取降低软删除资产占位。新增读图、连接等待、建图完成与重试指标，并复用任务积压监控。

代码路径估算，正常首次抽取且存在候选的资产由约 44 次数据库交互降为约 20 次，包含事务控制语句。普通概览和一跳分别约 6 次和 5 次，不计网关鉴权。以上为代码计数。已有 CI 万级资产场景提供优化前基线，新版本尚无真实并发或吞吐数据。本次用户要求先优化 Server，按约定未运行测试套件、未发布 test 环境。细节见 [资产图谱运行手册](runbooks/asset-graph.md)。

## 资产图谱 Jev 复判与全局调度（2026-12-18，本地候选）

基于 test `edca0ae`（PR #349，含 PR #348）完成代码和隔离验证，随后快进至 `9d60b3f`（PR #350，仅 Manticore 部署与 CI 配置变动）。整合上一轮读图准入、SQL 合并和建图检查点，采用现有 Jev 客户端单次复判。DeepSeek 五维理解及 PostgreSQL 召回继续沿用；对最多 8 份候选按三道独立 Noul 问题判定，阈值 0.85/0.80/0.90，任一道通过即可入选，最多发布 5 条主动推荐。DeepSeek 复判可由配置人工切回。Jev 429/529 使用服务端反馈与已有退避的较大值；未知结果和永久失败保留旧推荐、结束本次更新。当前来源、账号、租约及候选可见性仍在实际发送或发布处校验。

单个 BullMQ 定期调度任务按到期账号和可用名额补任务，全局并发配置默认 2、上限 500，单账号串行、每 Worker 图谱 PostgreSQL 池最多 4 连接。TypeScript、改动文件 Lint、50 项定向单测和 10 项隔离 PostgreSQL/Redis 集成用例最终通过。跨账号并行和同账号串行的用例确认等待模型期间连接归还池。一次联合复验的纲要采用用例未立即领取，单独及随后联合复验均通过，暂未复现原因，断言已增加回执诊断信息。最新万级资产本机回环样本（5,000 入边节点）首屏首次 152 毫秒、热读 P95 4 毫秒，一跳首次 3 毫秒、热读 P95 3 毫秒。此次使用模型替身，真实 Jev 的中文关联准确率、共享输入影响与平台级并发容量尚需实测；代码待发布。详见 [资产图谱运行手册](runbooks/asset-graph.md)。

## 资产图文纲要与深度洞察（2026-12-22，本地候选）

自由创作首次自动纲要、手动纲要、链接纲要和深度洞察共用资产输入解析。标题、正文、图注和每个原图位置随同一条用户消息进入模型。按 Resource ID 去重读取和签名，以 OSS 公网 HTTPS 原图 URL 发送，重复图片保留原来的所有位置。外部文章图片经过现有受控下载与临时 OSS 上传，完成后清理临时对象。删除小红书图文纲要的逐图解读及中间结果读取。独立图片导入继续生成用户可读的逐图解读正文。首次已有纲要或排队期间被编辑的任务跳过自动生成，原文版本与结果采用沿用事务校验。图片准备错误通过任务、run 和分栏返回，已知未提交模型的失败可以安全重试。

Server 基于 test `77780e0f`，Agent 基于 `d462891`，App 只读核对 `f85b62d`。CodeGraph 确认自动、手动和洞察均调用 `assetTemplateSource`，后台签名沿用 `StorageService.playbacksForTask`。Apifox 花火 AI 主文档的 9 个相关公开接口已同步并逐项回读。现有 App 自动纲要使用分栏错误信息，手动生成当前仍显示通用失败提示，Server 已返回对应业务错误码和消息。

Server Typecheck、Lint、Build 通过，2041 项单元及契约用例均已通过验证，其中最终并行复跑的 release gate 有一项超时，单独复验 25 项通过。隔离 PostgreSQL、Redis、Manticore 集成 remaining 685 项通过、14 项按环境条件跳过；FunASR 65 项首轮通过，补齐包含标题的录音请求断言后定向复验通过；workflows 230 项通过、7 项按环境条件跳过，取消后的共享文档恢复用例首次未领取任务，单独复验该组 3 项全部通过。最终图文与录音定向复验 16 项通过。Agent Typecheck、320 项测试、Studio 构建及测试/生产模式的本地 Studio smoke 通过。测试覆盖自由创作纯图片、图文混排、重复原图、手动和自动纲要、深度洞察、外站链接、原图公网签名、格式错误及准备失败重试，捕获每次正常生成只提交一次完整视觉消息。

本地验收使用模型与 OSS 替身。实际部署模型的图像识别质量和单次输入能力留待测试环境验收。数据库迁移和历史数据补算为零。发布顺序为 Agent 就绪后再更新 Server API 和 Worker，本次为本地候选。

- 2026-12-23：补齐手机内录/外录默认标题，修复自动纲要与标题版本竞争；59 项隔离集成和 3 项单元通过，见 docs/acceptance/content-asset-titles.md。
