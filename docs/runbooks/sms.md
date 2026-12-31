# 阿里云短信服务与命令行工具

阿里云通用发送和回执查询位于 `src/integrations/aliyun-sms.ts`，使用官方 `@alicloud/dysmsapi20170525@4.6.0` SDK。登录验证码渠道由 `src/integrations/sms.ts` 选择。正式环境使用阿里云，开发和测试环境配置 Auth 项目发送地址后，经统一 elon 渠道发送验证码。

官方依据：[API 接入说明](https://help.aliyun.com/zh/sms/getting-started/use-sms-api)、[SendSms](https://help.aliyun.com/zh/sms/developer-reference/api-dysmsapi-2017-05-25-sendsms)、[QuerySendDetails](https://help.aliyun.com/zh/sms/developer-reference/api-dysmsapi-2017-05-25-querysenddetails)。

## 环境配置

本机主服务从根目录 `.env` 读取 `ALIYUN_RAM_ACCESS_KEY_ID`、`ALIYUN_RAM_ACCESS_KEY_SECRET` 及已审核的花火身份验证码模板。

```dotenv
SMS_ALIYUN_REGION_ID=cn-hangzhou
SMS_ALIYUN_SIGN_NAME=触达科技
SMS_ALIYUN_TEMPLATE_CODE=SMS_508520316
SMS_ALIYUN_CODE_PARAM=code
SMS_ALIYUN_CONNECT_TIMEOUT_MS=3000
SMS_ALIYUN_READ_TIMEOUT_MS=3000
```

使用阿里云时，API 启动需要 RAM 凭据、已审核签名和验证码模板。验证码通过所选渠道投递，接口响应只返回票据。

Compose 只向 API 注入短信参数；Admin/Scheduler/Migrate 不新增短信凭据要求。登录验证码默认由服务端随机生成，使用配置的单一变量名写入模板；模板若包含其他变量，应使用通用工具显式提供，不能直接用于当前登录适配器。

### 飞书测试验证码

同事可从 `test` 拉取代码，沿用本机依赖，在私密 `.env` 配置团队提供的 Auth 项目发送地址 ，再启动 API。已有本机 Compose 依赖时，可运行 `docker compose --env-file .env up -d --no-deps --build api-server`。之后通过 App 调试包或本机 API 申请验证码，从飞书群取码。

在 `APP_ENV=development` 或 `APP_ENV=test` 的 API 私密环境配置中填写 `HUAHUO_MESSAGE_URL`。Compose 从 `.env` 读取，本机直接运行从所选的 `.env.host` 读取。填写 Auth 的 `huahuo-server` 项目、`elon` 渠道发送地址。维护 Worker 复用这个配置发送[接口健康通知](../acceptance/data-providers.md#飞书接口异常与恢复通知)。机器人签名由 Auth 处理，Server 不再持有机器人地址和签名密钥。开发和测试环境固定使用 mock 票据。发送地址缺失时，申请验证码返回 SMS_PROVIDER_FAILED。只有正式环境使用阿里云短信。

`APP_ENV=test` 的 API 为所有合法手机号生成固定验证码 `888888`，继续通过 Auth 投递至飞书。无需新增配置。仅限隔离的内部测试环境，知道手机号和固定码的人可以登录对应的测试账号。登录必须持有该手机号已投递、未过期且未使用的票据。开发环境继续使用随机码。

飞书群收到环境、脱敏手机号、六位验证码和有效期。所有符合现有手机号格式的号码均可用于测试。飞书票据只能在启用飞书的 API 实例登录或重放，正式环境仅接受真实短信票据。测试环境使用独立于正式环境的身份库和 JWT 密钥。

通知传输由 `src/integrations/auth-messages.ts` 的 `AuthMessages` 统一提交 `{text}`，携带验证码请求 ID 作为 `Idempotency-Key`，验证 Auth 的 `deliveryId`。超时或投递不明不自动重发，避免同一验证码重复发送。API 私密配置从旧两个飞书变量迁移到 `HUAHUO_MESSAGE_URL`；旧变量已停止读取。

### 指定号码的登录验证码

生产环境仅为一个指定号码生成固定码，其余号码保持随机。测试环境保留上述规则。服务端先把 11 位手机号和带 `+86` 的输入归一化，再用号码摘要精确匹配 `IdentityService.sendCode` 中的指定号码。摘要用于避免在仓库直接展示手机号，不能作为保密措施。该例外仅改变申请登录验证码时生成的六位数字。阿里云仍须受理生产短信，登录仍须验证同一手机号的有效票据和验证码。重发、冷却、有效期、输错次数和一次性消费规则保持不变。

知道指定号码和固定码的人在申请到票据后即可登录，无需读取短信。建议仅使用无敏感数据和额外权限的专用账号。取消例外时删除对应的号码匹配分支并重新发布 API。已签发的票据仍按原有效期处理。

## 登录验证码

```http
POST /api/v1/auth/sms-code
Content-Type: application/json
X-Idempotency-Key: <本次请求的稳定唯一键>

{"phone":"<接收手机号>","purpose":"sign_in"}
```

成功响应包含 `smsRequestId`、`cooldownSeconds` 和 `providerMode`。阿里云为 `live`，飞书为 `mock`。后续 `/api/v1/auth/login` 使用最近一次发送成功返回的票据、对应的验证码、`clientType:app` 和稳定 `clientId`。

[验证码服务](../../src/modules/identity/otp-store.ts) 使用 Redis 保存票据、发送回执、冷却和失败次数。手机号及客户端幂等键使用 HMAC 摘要。验证码从申请时起有效 5 分钟，只有当前有效票据保存验证码的 HMAC 摘要，验证成功后立即删除该摘要。发码回执不含验证码，带幂等键的回执保留 24 小时以拒绝迟到的重复发送，其他回执保留 5 分钟。过期数据由 Redis 自动回收。

重发得到渠道受理确认时，Redis 在同一条 Lua 脚本中标记发送成功并替换当前有效票据。即使两次验证码数字相同，旧 `smsRequestId` 也会在登录时返回 `401 SMS_CODE_EXPIRED`。重发失败、超时或投递未确认时，原票据仍可在原有效期内使用。更早的发送请求若在新票据生效后才得到受理确认，返回 `409 SMS_CODE_EXPIRED`。

Redis 按手机号在登记新申请时分配递增序号。幂等重试和被限流的申请不分配序号。回执确认时比较申请序号，即使两次申请的到期时间相同，迟到的旧回执也无法覆盖更新的已确认票据。登录消费后保留票据标识和序号直到过期，防止旧回执重新生效。序号计数器在最后一次登记后保留 5 分钟。遇到没有序号的旧版票据，仍按到期时间比较，时间相同则保留已确认的票据。

每个手机号申请验证码后冷却 60 秒。使用该手机号最新一张票据登录成功后，冷却立即解除，退出后可直接申请新码。登录失败或使用旧票据登录成功时，最近一次申请的冷却仍然有效。

每个手机号 24 小时内最多发送 10 次，同一 IP 每小时最多发送 20 次，登录成功不重置这两项额度。Redis 在同一次原子操作中依次检查幂等键、冷却、锁定及发送额度，再登记发送请求。

- 网络重试复用原幂等键。有效且已确认的请求返回原 `smsRequestId`，`cooldownSeconds` 按当前剩余秒数向上取整，冷却结束后为 0。已被新码替代的旧票据重放返回 `409 IDEMPOTENCY_KEY_EXPIRED`。
- 主动重发使用新幂等键。冷却期间返回 `429 SMS_RATE_LIMITED`，响应头 `Retry-After` 给出剩余整秒数，向上取整。例如经过 40.2 秒后返回 20。该请求不重置冷却、不计入手机号和 IP 额度，也不调用发送渠道。
- 冷却后先检查手机号是否因错码被锁，再检查 IP 和手机号的发送额度。被锁时返回 `429 SMS_RATE_LIMITED`，`Retry-After` 为剩余锁定秒数向上取整。发送额度超限仍提示 60 秒。额度扣减和冷却从登记请求时算起，渠道拒绝、超时均不退还额度。

登录时 Redis 原子校验并消费验证码。PostgreSQL 事务负责用户、会话与登录结果幂等，提交后才按请求 ID 解除冷却。事务回滚时验证码仍已消费，需等冷却结束再申请。提交后若 Redis 暂时不可用，登录结果保持成功，冷却按原期限自动结束。

登录时只对有效票据的错误验证码计数，按归一化手机号跨票据、跨 IP 累计。前 5 次错误均返回 `401 SMS_CODE_INVALID`。每次错误重新计时 5 分钟，成功验证清零。第 5 次错误后锁定 5 分钟，锁定期间提交有效票据返回 `429 SMS_CODE_ATTEMPTS_EXCEEDED` 及剩余锁定秒数，过期票据仍返回 `401 SMS_CODE_EXPIRED`。依赖异常和升级说明见[登录限流](p02-identity.md#登录限流)。

## Flutter 真实短信联调

Flutter 真实短信联调统一使用 `huahuo-server-dev` 的 `127.0.0.1:3000` API。本机服务由根目录的 `.env` 和 `compose.yaml` 启动，开发 RDS 与镜像中的 `migrations/0001_initial_schema.sql` 对齐。

```sh
docker compose --env-file .env ps api-server
docker compose --env-file .env up -d --no-deps --build --wait api-server
curl --fail http://127.0.0.1:3000/health/ready
```

Android 调试包使用 `--dart-define=HUAHUO_SERVER=http://localhost:3000`。在选定设备上运行 `adb -s <device-id> reverse tcp:3000 tcp:3000` 后打开 Flutter 登录页。使用可接收短信的测试号码，首次发送后等 60 秒再重发，勾选协议并输入第二条短信里的验证码。验证通过后 App 应进入首页。收件情况由测试人确认，服务端按 Redis 临时回执和数据库会话确认重发及登录结果。

如果 Mac 键盘在 Android 模拟器的输入框中无效，检查对应 AVD 的 `config.ini` 是否设置 `hw.keyboard=yes`。修改后重启 AVD，`adb -s <device-id> shell am get-config` 应显示 `qwerty`，并重新建立 `adb reverse`。本机 `Huahuo_API_31` 和 `Huahuo_API_36` 已启用该设置。

2026-11-12 在 Android API 36 模拟器和现已退役的 `13000` 实例完成真实联调。Flutter 发起首次发送和重发，两次请求相隔 119 秒。冷启动模拟器后从当前页面重新获取一条验证码。三次 `POST /api/v1/auth/sms-code` 均返回 200，隔离库记录三条 `live` 受理。用户输入最新短信中的验证码后，`POST /api/v1/auth/login` 返回 200，最新票据被消费，创建了一个 App 会话和一个默认工作区，模拟器进入首页。

Flutter 登录页在手机号无效或填入六位码但缺少当前请求票据时显示对应提示。后端 Typecheck、Lint 和 35 项短信及认证相关测试通过。Flutter 定向分析、7 项认证测试和 Android 调试构建通过。隔离数据库迁移成功，`public` 物理外键数为 0。

## 通用工具

`pnpm sms --help` 查看用法。输入从 stdin 读取，限制 8 KiB；支持一个中国大陆号码，不接受逗号群发。

```json
{
  "phone": "<接收手机号>",
  "signName": "触达科技",
  "templateCode": "SMS_508520316",
  "templateParams": {"code": "<验证码>"},
  "outId": "<可选业务关联标识>"
}
```

```sh
# 校验并显示脱敏预览；不发起网络请求。
pnpm sms preview < /path/to/sms-request.json

# 向阿里云显式提交一次；配置来自私密环境。
pnpm sms send < /path/to/sms-request.json
```

工具输出为 JSON，包含 `status:accepted`、`bizId`、`requestId`、`outId`、脱敏手机号和中国时区的 `sendDate`。它不输出短信变量、短信正文或密钥。无需 tsx 的构建产物入口为 `node --env-file-if-exists=.env dist/entrypoints/sms.js`，先执行 `pnpm build`。

查询输入使用上次受理结果中的 `bizId` 和 `sendDate`：

```json
{"phone":"<接收手机号>","bizId":"<发送返回的BizId>","sendDate":"<yyyyMMdd>","page":1,"pageSize":10}
```

```sh
pnpm sms query < /path/to/sms-query.json
```

返回状态 `sending/delivered/failed/unknown`，空列表表示当前尚未查到记录。API 支持最近 30 天的记录；服务校验真实日历日期和分页边界，超出供应商查询窗口由其返回错误。查询结果省略供应商的 `Content` 和原始手机号。

通用工具不创建登录 OTP 记录，手工发送的数字不能据此用于 App 登录；App 登录必须通过上述认证接口生成票据。

## 受理、送达与重试

`Code=OK` 仅表示网关受理，只有 `QuerySendDetails.SendStatus=3` 才标为送达；`1/2` 分别表示发送中/失败。发送不会自动轮询或自动重发，由调用方用回执查询确认最终结果。

`SendSms` 无供应商幂等能力。SDK 的新旧两套重试配置均禁用；`outId` 是关联字段，不是供应商幂等键。每次手工执行 `send` 都是一次新的发送，同一 `outId` 也不能用于安全重发。

SDK 超时、网络异常或缺失受理字段归为 `unknown`。登录流程保留已有 `pending` 记录，同请求键重试返回 `SMS_DELIVERY_NOT_CONFIRMED`，不会再次调用供应商，也不能用该票据登录。明确业务拒绝才写 `failed`。已有 `sent` 表示网关已受理，不宣称运营商已送达。未知结果需人工在控制台按号码/日期核实；本轮未增加自动对账任务。

错误只输出受控错误码、结果分类和供应商 RequestId，不转发可能含签名请求、手机号或验证码的 SDK message/data/cause。

## 2026-11-12 短信适配器验收

- Typecheck、Lint、Build、337 项 unit/contract 全部通过；其中短信 28 项使用模拟 SDK 响应，覆盖 HTTP 200 业务失败、超时不重试、脱敏、前导零、模板变量、回执枚举及配置边界。
- 120 项真实隔离 PostgreSQL/Redis/Milvus 集成测试通过；新增的两个短信用例使用模拟供应商，真实验证 OTP 持久化、登录、同键不重发、未知结果保持 pending 及拒绝登录。测试临时容器已清理，没有操作开发库或现有数据卷；外键为 0 和关系索引/CRUD 检查通过。
- 使用现有真实 RAM 配置，只读查询并核对签名与模板审核通过。用户明确提供测试号码后，通过本服务/工具和真实 SDK 只提交一条随机验证码短信；第一次查询无记录，随后 sending，第三次查询 delivered，用户另行确认收到。验证码未落盘；原号码输入文件已删除。脱敏结果和关联 ID 保留在忽略提交的 `.local/sms-service/live-result.json`。
- 当前 App 为 `../huahuo-ai`，Git 已初始化但尚无 commit、无 origin。实际 `HttpAuthRepository` 的 `purpose:sign_in`、`clientType/clientId`、幂等头及响应解析与现有后端一致；只做源码核对和后端测试，未运行 Flutter 或改动 App。
- 业务四角色未重建，数据库 Schema/迁移未修改。本次止于短信服务、工具、配置和验收，不推进其他阶段。
