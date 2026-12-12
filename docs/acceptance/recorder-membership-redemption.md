# v0.3.0 录音卡会员兑换

录音卡随盒附实体兑换码。任意登录账号可手动提交已登记且未核销的码，领取该码登记的会员天数。服务端按成功核销的登录账号记录权益归属，同一个码只发放一次。

[飞书后端设计](https://r1mn4zjib7v.feishu.cn/docx/O0LRdeMSdoolV9xh3PLczbTknyf)

## App 对接

| 接口 | 请求和响应 |
| --- | --- |
| [GET `/api/v1/me/profile`](https://app.apifox.com/project/8965877/apis/api-532920384) | App 读取必返布尔字段 `data.profile.shouldShowRecorderRedemptionPrompt`。当前账号至少有一张仍绑定的录音卡，且从未成功领取过录音卡赠送会员时为 `true`，可弹出兑换码领取页。 |
| `POST /api/v1/membership/redemptions` | 只接收 `{"redemptionCode":"7K4MR9X3P6QT"}`，使用 App Bearer 登录鉴权。成功返回 `grantId`、`levelCode`、`startsAt` 和 `expiresAt`。原领取账号重复提交同一码时返回原回执。 |
| `GET /api/v1/membership` | 仅返回当前账号的 `data.membership`。到期的 `active` 或 `grace_period` 状态读取为 `expired`。 |
| `GET /api/v1/recorder-bindings`、`POST /api/v1/recorder-bindings` | 移除可选字段 `membershipRedemptionEligible`。App 从独立于设备绑定的入口提交兑换请求。 |

卡面使用 12 位连续字母及数字，排除易混淆的 `0`、`1`、`I`、`L`、`O`。服务端去掉首尾空白，接受 ASCII 大小写输入并统一转成大写。用户不能通过请求指定天数或领取账号。

| HTTP | 业务码及处理 |
| --- | --- |
| 400 | `RECORDER_REDEMPTION_CODE_INVALID` 表示兑换码格式错误。请求体结构错误沿用 `BAD_REQUEST`。 |
| 401 | 登录凭证无效或会话失效。 |
| 404 | `RECORDER_REDEMPTION_UNAVAILABLE` 表示格式正确但未登记。 `USER_NOT_FOUND` 表示待发放权益的登录账号已不可用。 |
| 409 | `RECORDER_REDEMPTION_USED` 表示该码已由其他账号核销。 `RECORDER_MEMBERSHIP_CONFLICT` 表示当前权益暂无法合并，兑换码保持未核销。 |
| 503 | `MEMBERSHIP_GRANT_UNAVAILABLE` 表示赠送天数无法计算出有效的到期时间，事务回滚，兑换码保持未核销。 |

首次发放从核销成功时开始，每天按 24 小时计算。服务端按码锁行，在一个事务内新增 `membership_grants`、更新 `account_memberships` 和回填 `redemption_codes.grant_id`。赠送档位沿用当前开发实现的 `pro`。已有权益的叠加方式待确认，当前保留冲突时不发放、不核销的处理。兑换未额外发积分。

弹窗按账号判断。任意天数的成功领取都会使字段返回 `false`，会员到期或重新绑卡后也一样。若账号仍绑卡且从未领取，兑换失败后字段仍为 `true`。已有付费会员的账号也按这两个条件判断，提交兑换时仍可能收到 `RECORDER_MEMBERSHIP_CONFLICT`。

2026-12-12 在隔离 PostgreSQL 和 Redis 中通过 HTTP 接口验证了绑定、解绑、跨账号换绑、1 天码成功领取及权益冲突后的弹窗状态。集成测试共通过 664 项，跳过 10 项。另通过 1,589 项单元及契约测试。已回读 Apifox 的 GET 用户资料响应定义和成功示例。

## 会员状态和计费边界（2026-12-11）

即使 `BILLING_MODE=disabled` 或计费策略与部署模式不匹配，两个会员接口也会注册并校验当前登录会话。兑换不查询 `billing_policies`。新建会员记录时，已有非空列 `account_memberships.policy_version` 记录当前配置的版本号。兑换不会改写已有记录的版本号。会员与积分初始化继续使用同一账号行锁。

`GET /api/v1/membership` 沿用 App Bearer 鉴权，无查询参数。缺少登录身份或会话失效返回 401。账号没有会员记录时返回 200，不写入免费会员或月度额度。此时响应如下。

```json
{
  "success": true,
  "data": {
    "membership": {
      "membershipId": null,
      "levelCode": "free",
      "status": "active",
      "expiresAt": null
    }
  },
  "traceId": "e2a5ead9-1731-4b83-8ffb-01c67c73d6b7"
}
```

已有记录的 `membershipId` 为 UUID，`expiresAt` 为 UTC 时间或 `null`。兑换成功后按回执中的 `levelCode` 和 `expiresAt` 核对当前权益。原来同时读取 `monthlyCredit`、`permanentCredit` 或 `account` 的调用方需改用 `GET /api/v1/account/credits`。该接口以及首页额度、用量查询仍受计费开关控制。赠送和状态查询均不初始化积分、不产生积分流水、不改变余额或消费准入。

Apifox 主分支已有兑换条目，未找到独立的状态查询条目。客户端核对范围见 [App 参照](../app-reference.md)。

已回读核对花火 AI Apifox 主分支的请求、响应说明和示例。 [会员兑换](https://app.apifox.com/project/8965877/apis/api-546808700) · [绑卡列表](https://app.apifox.com/project/8965877/apis/api-542191962) · [绑定录音卡](https://app.apifox.com/project/8965877/apis/api-542192095)

## 发码与印卡

超级管理员登录管理后台，进入「兑换码管理」，填写生成数量和会员赠送天数，点击「生成」。每批最多 10,000 个码，最少赠送 1 天。天数须能计算出四位年份的接口到期时间。生成后页面刷新列表，以生成时间倒序分页显示兑换码、赠送天数、核销状态和生成时间。印卡使用未核销码的原值。

后台 `GET /admin/api/v1/redemption-codes` 分页查询。后台 `POST /admin/api/v1/redemption-codes` 接收 `count` 和 `grantDays`，沿用后台 Cookie 会话、同源校验及 CSRF token，使用 `X-Idempotency-Key` 避免同一批生成请求因重试而重复执行。生成使用 Node 的安全随机数，通过主键去重，碰撞时补足随机码。批次写入和后台审计同事务提交，生成接口返回成功登记的数量，审计记录数量和赠送天数。

## 会员独立验收（2026-12-11）

本地隔离 PostgreSQL 和 Redis 验证了关闭计费后后台生成 7 天码、用户兑换和后台显示已核销。另用 90 天码验证会员状态、重复领取、跨账号拒绝，以及积分批次、使用周期和流水均未创建。计费策略模式不匹配时，会员可兑换和查询，积分接口仍拒绝请求。启用计费后，兑换前后已有账号的积分余额、月度额度和消费准入一致。测试还覆盖会话归属、并发、过期会员和发放失败回滚。

全量结果见 [进度记录](../progress.md)。本次沿用 0035 账本，无需迁移或调整环境变量。

## 初次发码的迁移与发布（历史记录）

测试环境实际发布基准为 `0be0aa0`，已应用迁移 0027。0028 将 `member` 原地改为 `membership_grants`，保留记录、索引和授权。0029 把空的旧码表切换为 `redemption_codes`，移除设备 SN 列，更新主键和格式约束，增加必填的 `grant_days`。如果目标仍有旧码，0029 会失败并回滚该文件。0030 为后台分页查询增加索引，并授予后台角色所需的列级读取和插入权限。 [测试发布记录](https://github.com/kyriswu/huahuo-server/actions/runs/48489827827)

发布清单标记数据库和 API 的不兼容变化。需协调迁移与 API 切换，执行新增迁移时沿用四个数据库运行角色的发布范围。此次验证在本地与隔离库进行，测试环境仍运行上一成功候选。

## 初次发码的验收（历史记录）

定向用例覆盖后台会话、角色及 CSRF 校验、批量生成、并发重试、列表分页、用后台生成的码完成 App 兑换，以及未绑卡兑换、1 天、7 天和 30 天、大小写、旧码格式拒绝、未登记码、同一码并发、发放失败时事务回滚、已有权益冲突和同号重试。迁移验收覆盖表名、数据保留、角色权限、索引及业务物理外键数为 0。

Node 26.11.0 和 pnpm 10.15.1 下通过类型检查、Lint、构建和 1,455 项单元及契约测试。升级演练从 0027 到 0030，应用 0028、0029、0030，重放无待执行迁移。

真实隔离 PostgreSQL 和 Redis 集成测试通过 628 项，跳过 9 项。测试运行真实 Admin 与 App API，核对 7 天码从后台生成、App 核销到后台显示已核销。本地 Chrome 使用接口替身核对菜单、表单校验、网络失败后重试、列表翻页、手机宽度和普通运营账号的导航。

CodeGraph 已核对现有 Admin 入口，索引尚未包含新增符号。新增调用关系通过当前源码及隔离 HTTP 集成测试核对。
