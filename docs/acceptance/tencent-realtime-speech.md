# 腾讯云实时语音识别临时凭证（P07 补充）

## 范围与状态

用户于 2026-12-23 确认客户端使用腾讯云实时语音识别 SDK，授权实现后端 STS 凭证领取。Server 新增 `POST /api/v1/speech/credentials`，SDK 持临时凭证直连腾讯云。功能默认关闭。随后用户提供测试配置并授权测试发布；真实 STS 签发已验证，客户端真机识别尚未验收，未修改 App 或数据库 Schema。部署结果见文末验收记录。

与现有 FunASR 资产转写任务独立；本接口不创建 ContentAsset、Resource、Task，不进行识别分钟计费。无需迁移或回填。

## 客户端契约

请求：`POST /api/v1/speech/credentials`，携带现有花火 `Authorization: Bearer <access token>`，无请求体、查询参数和 Idempotency-Key；空 JSON 对象也返回 400。入口沿用现有 `auth_request`，业务路由读取可信用户/会话身份，领取前及返回前均通过 PostgreSQL `assertScope` 校验。无有效身份、会话撤销/到期或用户停用时不返回凭证。

成功返回 200、`Cache-Control: no-store`，格式如下（均为示意值）：

```json
{
  "success": true,
  "data": {
    "appId": "1250000001",
    "tmpSecretId": "<temporary-secret-id>",
    "tmpSecretKey": "<temporary-secret-key>",
    "token": "<sts-token>",
    "expiresAt": 1800001800,
    "serverTime": 1800000000
  },
  "traceId": "<trace-id>"
}
```

`appId` 是字符串；两个时间字段均为 Unix 秒。客户端同时向 SDK 提供临时 SecretId、SecretKey、Token，不能遗漏 Token。仅在内存保存，退出登录/切换账号时清除；剩余不足 300 秒时，在下一次开始识别或重连前重新领取。不假定运行中的 SDK 支持原地更换凭证；已建立连接过期后的实际行为需按客户端 SDK 版本实测。

| HTTP | 业务码 | 含义 |
| --- | --- | --- |
| 400 | BAD_REQUEST / IDEMPOTENCY_NOT_ALLOWED / IDEMPOTENCY_HEADER_CONFLICT | 请求体、查询或幂等头不符合契约 |
| 401 | UNAUTHORIZED / AUTH_SESSION_EXPIRED | 身份缺失、用户与会话不匹配、停用或过期 |
| 413 | REQUEST_REJECTED | 请求体超出 1 KiB |
| 429 | SPEECH_RATE_LIMITED | 领取或签发超限；`Retry-After: 60` |
| 503 | SPEECH_NOT_CONFIGURED | 未开启功能 |
| 503 | SPEECH_PROVIDER_UNAVAILABLE | STS 调用失败或返回无效凭证 |
| 503 | SPEECH_CREDENTIALS_UNAVAILABLE | Redis/业务会话依赖异常、签发等待超时或锁失权 |

错误响应沿用 `{success:false,error:{code,message,userMessageKey,retryable},traceId}`。现有入口也可能直接拒绝无效/已被替换的花火 Bearer，不应依赖所有 401 都有 JSON 业务体。413/不支持的 Content-Type 等框架错误沿用公共错误处理。

## 配置及供应商要求

四项启动配置仅加载到 API 角色，Compose 也只给 API 注入；`.env.example`、Compose 本地/云模板、宿主调试模板及已有 K8s API 模板已补充空值示例。

| 配置 | 默认/要求 |
| --- | --- |
| TENCENT_ASR_ENABLED | false；启用为 true |
| TENCENT_ASR_APP_ID | 启用必填，腾讯云应用 ID |
| TENCENT_ASR_SECRET_ID | 启用必填，专用 CAM 子账号永久 SecretId |
| TENCENT_ASR_SECRET_KEY | 启用必填，专用 CAM 子账号永久 SecretKey |

通过官方 `tencentcloud-sdk-nodejs-sts@4.1.100` 调用 `GetFederationToken`，锁文件锁定其公共依赖。固定 STS 域名 `sts.tencentcloudapi.com`、地域 `ap-beijing`、SDK 请求超时 5 秒、临时有效期 1800 秒，无应用层自动重试。Policy 使用 URL 编码的 JSON，Name 固定为仅含英文字母的 `HuahuoRealtimeSpeech`：

```json
{"version":"2.0","statement":[{"effect":"allow","action":["name/asr:RealtimeRecognition"],"resource":"*"}]}
```

专用子账号需具备调用 STS 及委托实时识别的必要权限；临时权限与签发账号权限取交集。此接口要求永久密钥签发，不应传入另一组 STS 临时密钥。开启前确认该腾讯云账号已开通实时语音识别。

参考：[临时密钥指引](https://cloud.tencent.com/document/product/1093/140400)、[GetFederationToken](https://cloud.tencent.com/document/product/1312/48195)、[ASR CAM 权限](https://cloud.tencent.com/document/product/598/98096)、[iOS 实时 SDK V2](https://cloud.tencent.com/document/product/1093/133355)。

## 缓存、限流与安全边界

- Redis 键包含部署前缀、APP_ENV、固定策略版本、签发配置指纹、用户和会话。配置指纹包括 AppId/SecretId/SecretKey；轮换密钥时旧缓存不再命中，键中不出现明文凭据。
- 仅复用剩余超过 300 秒的凭证。缓存 TTL 根据供应商 `ExpiredTime` 设置，不滑动续期；无效、损坏、过期缓存均不返回。
- Redis Lua 原子限制每 60 秒同会话 10 次、同用户 20 次、全局 600 次领取，以及全局 60 次实际 STS 签发；全局范围为同一环境和签发配置。缓存命中也计领取次数；拒绝不会延长窗口。
- 多实例通过 10 秒 Redis 租约合并同一会话签发，等待上限约 7 秒（另受单个 Redis 命令超时约束）。写缓存必须验证锁持有人；锁失权后丢弃本次结果，不覆盖其他实例。Redis 故障不会绕过限流调用 STS。
- 永久密钥只在 API 进程中；临时凭证保存在 Redis 并通过 TLS 的用户入口返回。Redis 及其持久化/备份应按敏感数据管理。日志仅记录签发事件、用户/会话、过期时间及合法 RequestId；供应商原始异常不携带至日志或追踪。
- 本地缓存失效不等于撤销腾讯云凭证。花火退出/停用后阻止继续领取，但已发临时凭证在腾讯云侧仍有独立有效期。
- 领取限流不是识别分钟配额，客户端上报时长不是可信计费依据。本接口不提供单次使用、即时停止腾讯云连接或严格按用户计费保证。

## 源码参照与调用链

开发分支 `codex/realtime-speech-sts` 从 `liuyucheng@a3b9d88c` 创建独立工作树，原工作树已有改动保留。

首次编辑前在该工作树建立并查询 CodeGraph 项目 `huahuo-realtime-speech-sts`：`buildApiServer → buildBase / IdentityService / registerInternalRoutes`，核对 `readTrustedScope`、`assertScope`、事务封装及日志错误处理。完成后复查 `buildApiServer → registerSpeechRoutes → SpeechService.credentials → authorize / SpeechCredentialCache.get`，路由仅由 API 入口注册。

App 本机 HEAD 为 `535fcb20f09942b7fc6d4d5c718d602d5e1e4ba3`，工作树 clean。只读核对 `lib/core/platform/cd_inspiration_media.dart`，SHA-256 `aeeca0dfc3279c809565ca8790d6c5b7630beea53f9ab3979c8b1181651a486e`。该版本仍使用 `speech_to_text`，已检查 Dart/iOS Runner/Android App 中未发现腾讯云接入。因此实时 SDK 类型来自用户确认；客户端凭证字段绑定与真机识别尚未验证，未修改 App。

## 验证与未完成项

工具链：Volta Node 26.11.0、pnpm 10.15.1。

- 单元/契约测试使用模拟 SDK/service，覆盖最小 Policy、配置角色隔离、失败脱敏、无请求体契约、OpenAPI 鉴权和 no-store。相关公共 HTTP、角色、日志、监控与生命周期回归合计 113 项通过（11 个文件）；初次回环监听被沙箱 EPERM 拦截，获得执行权限后同一组测试全部通过。
- `pnpm typecheck`、本次变更文件的 ESLint、`git diff --check` 均通过。
- 隔离真实 PostgreSQL 17.9、Redis 7.4.8：`tests/integration/speech.test.ts` 16 项通过。包括双 API 实例合并、不同用户/会话/环境/密钥隔离、TTL、刷新、损坏缓存、撤销/停用/到期、签发中撤销、三层领取及全局签发限流、锁失权、Redis 故障。腾讯云 STS 是替身，不代表真实供应商已接通。
- 标准命令 `pnpm test:integration --speech` 在业务测试前被既有发布清单拦截：`RELEASE_REHEARSAL_PLAN_MISMATCH`。专项验证使用临时 runner，复用 `scripts/integration.mjs` 的独占容器、随机凭据、回环绑定、标签归属校验和清理，执行全新测试库迁移后仅运行 speech 测试；没有执行发布升级演练或修改门禁。测试容器与凭据已清理，无开发数据库或已有数据卷被修改。
- 初次 Apifox 核对没有 `/speech` 条目，开发阶段未自行新建。用户随后明确要求同步，已按下文记录创建并回读。

## 测试发布准备（2026-12-23）

用户授权部署后，将本功能移入基于实际测试成功版本 `c58cd3d90ae7c7ba7969211bac961dbc8ec1fca4` 的独立 `codex/realtime-speech-release` 工作树。保留最新测试分支的鉴权、后台及 H5 改动；未修改原工作区。重新索引并复查当前工作树调用链，只有 API 注册语音路由。

- 受保护发布控制版本 `0c5991312b8b9d0da0903089c9eef606dc7ed7b0`；只读核对五个运行角色均就绪，实际镜像与成功回执一致。本期只选择 `api-server`，其他四个角色保持现有镜像。
- 新发布清单基准为上述实际成功 SHA，无迁移、回填或旧接口改动；候选配置只供 API 使用。`verify-config.mjs` 校验启用状态、AppId 格式及凭据存在，不输出值。
- 在最新候选上，完整构建、类型检查、Lint 和 diff 检查通过；11 个相关单元/契约测试文件共 115 项通过。
- 标准 `pnpm test:integration --speech` 通过：隔离升级演练基准与候选均为版本 80，无待执行迁移，重放为空；16 项语音业务测试通过。真实依赖为隔离 PostgreSQL、Redis 和标准 runner 的 Manticore；其中 STS 仍为替身。临时容器和凭据已清理。
- 使用用户提供的私有配置调用真实腾讯云 STS，返回完整临时凭证且有效期 1800 秒；未发送音频、未调用实际识别计费服务。此前开发阶段的发布清单阻塞已由本次正式清单及演练消除。
- 测试环境自动发布结果见下文；客户端实时 SDK 真机识别、凭证到期重连仍待验收。STS 成功不等于识别端到端通过。


## Apifox 同步（2026-12-23）

用户在部署期间明确要求更新文档。核对「花火AI」项目 `8965877` 的唯一活跃主分支 `8771298`，按方法和路径查重后，在现有「音视频处理」目录创建 [领取实时语音识别临时凭证](https://app.apifox.com/project/8965877/apis/api-551118569)（接口 `551118569`）。

回读逐项核对项目、目录、POST 路径、Bearer `{{accessToken}}`、无请求体/查询参数、六个成功字段及其必填类型、公共错误 envelope、响应头、8 类 HTTP 状态、13 个响应示例及描述全部一致。补充 415/500 公共框架错误、入口 401 可能不是 JSON、两类幂等头均禁止、Unix 秒、Token 不可遗漏、缓存刷新和限流；示例均为占位值，未写入任何真实凭据。状态为「联调中」，不代表客户端真机识别已通过。

## 测试环境部署结果（2026-12-23）

[功能 PR #460](https://github.com/kyriswu/huahuo-server/pull/460) 经完整 CI 自动合入 `test`，业务 SHA 为 `b582fd84d8b71e440fe34f4db1b62e7265e88e28`。[测试发布 #51243916076](https://github.com/kyriswu/huahuo-server/actions/runs/51243916076) 已成功，受保护控制 SHA 为 `0c5991312b8b9d0da0903089c9eef606dc7ed7b0`。

- 预检：候选镜像构建、实际配置校验通过。用户私有配置经加密传输写入测试 API Secret，四键与来源逐项回读一致，其他键保持原值，一次性传输私钥已删除。初次发布机器人因没有 Secret 读取权限而停止在读取前；随后使用既有测试维护账号短时凭据完成，没有扩大机器人权限。
- 迁移：本期无迁移、回填或数据修正。发布保持现有数据库，未清空数据或改动已应用 SQL。
- 迁移验收：既有数据库和运行依赖检查通过。
- 容器切换：实际回执 `updatedRoles=[api-server]`。API 镜像为 `sha256:6e12ff222c32c539c751eabab9f3f1698b5aa1751d40821d43a9718645b2a0fd`；Admin/Worker/Scheduler 保持 `sha256:809c5d976f4098bcc5285bbf7af042a4fa94eaa4eea5127fb3506624a88e84fe`，H5 保持 `sha256:bdb14b5e6c677bed508c75d02f98bd4c932745ff6a67f763627ac21267673f42`。发布后独立回读，五个 Deployment 均为 1/1 就绪且镜像符合回执。
- 冒烟清理：流水线公网验收成功；独立 HTTPS 检查 `/health/live`、`/health/ready` 均返回 200，匿名 POST `/api/v1/speech/credentials` 返回 401，不泄露凭证。

测试环境未配置专用登录冒烟身份，本次没有伪造用户会话；带有效花火登录的公网领取仍待客户端联调。真实 STS 签发是在本地使用用户授权的同一配置完成，不能将公网健康检查视为认证业务或真机音频识别通过。没有调用实际音频识别计费服务。

## 测试代理修复（2026-12-23）

上线后的真实用户请求在约 5 秒出现 `SPEECH_PROVIDER_UNAVAILABLE`，部分请求在供应商返回前已断开。容器实测证实 API 没有 HTTPS_PROXY/http_proxy，且无公网直连；腾讯 SDK 自身只回退到小写 http_proxy。之前的本地 STS 成功和公网健康不能覆盖这个依赖路径。

新增仅 API 语音签发器读取的可选 `TENCENT_ASR_PROXY_URL`，测试配置为集群现有 HTTP CONNECT 代理。优先使用专用配置，否则按目标 URL 解析标准代理环境与 NO_PROXY；直连分支显式提供 Agent，避免 SDK 的 http_proxy 回退绕过 NO_PROXY。专用配置不改变其他供应商的出网路径，不新增依赖、不修改用户 API 契约或永久密钥。

发布基准仍为实际成功回执 b582fd84，只有 API 更新，无迁移和回填。测试私有配置只增加上述键，回读确认其余键不变；本期配置门禁验证实际 API 的专用代理地址。维护身份使用 15 分钟短时凭据，经一次性公钥加密传输，临时私钥已删除。

发布前在同一测试 API 容器对照：无代理真实 STS 5014ms 超时；显式代理真实 STS 71ms 成功，三项临时凭据齐全、剩余 1800 秒。不输出凭据，不调用语音识别。此时旧应用尚未加载新配置，不能把该探针等同于接口已恢复。

候选 build/typecheck/lint 通过，7 项语音单元测试（含专用代理优先级、标准 HTTPS_PROXY、NO_PROXY 与 SDK 回退隔离）通过；标准隔离升级演练 80→80、16 项真实 PostgreSQL/Redis 集成通过，集成测试的 STS 使用替身。CodeGraph 在当前工作树复查 API→TencentSpeechSts 与 loadConfig→loadSpeechConfig，源码确认非 API 角色提前返回。Apifox 公共调用契约未变，跳过契约重写。部署后仍须使用新镜像的实际适配器验证真实 STS，并核对带身份请求恢复。

### 代理修复部署与新容器实测

[PR #462](https://github.com/kyriswu/huahuo-server/pull/462) 已合入 test，业务版本 `5fb42e5788452b008daed47b5db9f6d906ae1f47` 经 [发布 #51252632518](https://github.com/kyriswu/huahuo-server/actions/runs/51252632518) 成功部署。完整 CI、实际配置预检、数据库/运行依赖核验、API 切换和公网冒烟通过；无数据库迁移。

独立回读确认仅 API 更新为 `sha256:663391f3f6acab8675c78efb5472f91b7e71e7e4c0d750b817ce70d67acaf0e6`，其他四个角色保持前次成功镜像，五个服务均 1/1 就绪。

在该新 API 容器内，直接调用镜像中的 `loadSpeechConfig('api-server', process.env)` 和 `TencentSpeechSts.issue()`，确认专用代理已加载、AppId 与实际配置一致、三项临时凭据完整，真实签发耗时 176ms、有效期 1800 秒。没有打印临时或永久凭据，没有调用音频识别。首次验收脚本漏传 env 导致检查失败，未执行到 STS；修正脚本后上述实际适配器实测通过，不将首次失败计为成功。

公网 `/health/ready` 返回 200（347ms），匿名语音请求返回 401（144ms）。使用现有 Apifox 页面选择测试环境发送无体 POST，返回 401 UNAUTHORIZED（317ms），traceId `3789710b98a3641f70c1850cc01094da`，说明该调试上下文没有有效登录。未伪造会话或绕过鉴权。带有效登录的接口成功响应待客户端重试后核对；不把容器 STS 成功或匿名拒绝视为端到端接口验收完成。

Apifox 原条目仅更新验证范围至当前部署版本及以上已验/未验边界，回读确认描述一致，方法、路径、请求、鉴权、响应和占位示例均保持不变。
