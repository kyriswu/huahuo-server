# v0.3.0 录音卡会员兑换

录音卡随盒附实体兑换码。用户绑定设备后手动输入卡面码，服务端按完整码找到设备 SN，核验登录账号当前有效绑定这台设备。未核销的设备换绑后由当前账号兑换。已发放会员归原领取账号，每台设备只能发放一次。

[飞书后端设计](https://r1mn4zjib7v.feishu.cn/docx/O0LRdeMSdoolV9xh3PLczbTknyf) · [Figma 录音卡会员赠送页面](https://www.figma.com/design/9Ft5SlWWUABP0sDJ1e2NGL/?node-id=1963-14389)

## App 对接

| 接口 | 请求和响应 |
| --- | --- |
| `POST /api/v1/recorder-bindings` · `GET /api/v1/recorder-bindings` | 账务启用时，绑定结果或列表项增加可选的 `membershipRedemptionEligible`。设备已登记且未核销时为 `true`。客户端可据此显示输入入口。 |
| `POST /api/v1/membership/redemptions` | 请求体为 `{"redemptionCode":"1-5YUY9-6WG36"}`，沿用客户端鉴权。成功响应的 `data` 包含 `grantId`、`levelCode`、`startsAt`、`expiresAt`。同一账号仍有效绑定该卡时，重试返回原回执。 |
| `GET /api/v1/membership` | 返回当前权益。到期的 `active` 或 `grace_period` 会员在读取时显示为 `expired`，额度查询采用相同会员状态。 |

兑换支持完整 V1 码或半角横线分组，英文字母大小写均可。POST 兑换时锁定绑定行、兑换码行及账号会员行，在一个事务内新增 `member`、回填 `grant_id` 并更新当前权益。

| HTTP | 业务码及处理 |
| --- | --- |
| 400 | `RECORDER_REDEMPTION_CODE_INVALID` 表示卡面码格式错误。请求结构校验沿用统一错误。 |
| 401 | 登录态或会话无效。 |
| 404 | `RECORDER_REDEMPTION_UNAVAILABLE` 表示码未登记或当前没有本人有效绑定。 |
| 409 | `RECORDER_REDEMPTION_USED` 表示设备已发放给其他账号。 `RECORDER_MEMBERSHIP_CONFLICT` 表示账号有现存付费权益，兑换码仍可用。 |
| 503 | `BILLING_NOT_CONFIGURED` 或 `BILLING_POLICY_UNAVAILABLE` 表示账务功能或对应策略未就绪。 |

App 基线为 `../huahuo-ai@535fcb2`。已核对 `lib/features/cd_record_card/data/cd_recorder_bindings_repository.dart` 的响应解析、`lib/features/cd_record_card/cd_account_recorder_pairing_flow.dart` 的绑卡成功回调和 `lib/features/home/presentation/cd_home_page.dart` 的设备详情入口。原型有手动输入和稍后兑换。App 仍待接入新的资格字段和兑换请求。

两个既有绑卡接口的 Apifox 文档已回读核对。花火 AI 主分支的会员查询、额度查询及兑换接口尚无对应条目。 [绑卡列表](https://app.apifox.com/project/8965877/apis/api-542191962) · [绑定录音卡](https://app.apifox.com/project/8965877/apis/api-542192095)

## 发码与启用

内部发码工具从标准输入读取完整设备 SN，每行一台，最多 10,000 行。V1 用 AES-128 FF1 生成码体，输出按设备配对的印卡 CSV。下列命令在构建后运行。先在受控环境配置 `DATABASE_URL`（迁移所有者连接）及 `RECORDER_REDEMPTION_FF1_KEY_HEX`（32 个十六进制字符）。

```sh
umask 077
node dist/entrypoints/recorder-redemption-issue.js < device-serials.txt > print-cards.csv
```

重复导入同一 SN 和码可重印。已核销的设备不再输出到印卡 CSV。设备和码有冲突时整批回滚。V1 发码参数含前导零的 SN 保持原样。FF1 参数只供发码工具使用，API 通过库中明文码查 SN。

本地实现暂用已有时限档位 `pro`，从核销时起按 UTC 增加 3 个自然月，月末由 PostgreSQL 自然月运算截到目标月的最后一天。购买档位和已有会员叠加继续保留为产品待定项。兑换操作只写会员记录和核销状态，未另发积分。API 沿用 `BILLING_MODE` 和 `BILLING_POLICY_VERSION`。

## 迁移与验收

`0027_recorder_membership_redemption.sql` 新增两张空表及查询索引。API 只能读取兑换码及更新其核销相关列，发码登记使用内部工具。迁移不包含历史回填。演练基线为测试环境上次成功发布的 `db50713`。 [测试发布记录](https://github.com/kyriswu/huahuo-server/actions/runs/48299677059)

定向用例覆盖先绑后兑、跨账号换绑、核销后重绑、旧账号拒绝、并发和回执重试、已有权益冲突、码卡登记重跑以及发码批次回滚。算法用 NIST 向量和项目 V1 固定样例验收。

2026-12-10 使用 Node 26.11.0 和 pnpm 10.15.1 通过类型检查、Lint 和构建。单元及契约测试通过 1,455 项。真实隔离 PostgreSQL 17.9 和 Redis 7.4.8 集成通过 624 项，跳过 9 项。兑换和发码覆盖其中 11 项。增量演练从 0026 到 0027，重放无待执行迁移，四个运行角色权限、查询索引和业务 Schema 物理外键数为 0 均通过。发码测试使用固定测试密钥和隔离库，App 核对来自只读源码。

首次直接运行隔离套件时因原发布清单尚未登记 0027，升级演练停止。更新清单后重跑通过。单元套件的回环网络用例在默认沙箱超时，启用回环权限后全量重跑通过。CodeGraph 的现有索引覆盖绑卡、会员路由及已有调用方，新增符号未进入索引且本机 CLI 不可用，新增调用链用源码和真实 HTTP 测试复核。

测试库已应用 0027。首次滚动前的数据库验收发现 RDS 管理员账号通过平台角色继承了表的读取权限，普通运行账号的权限检查通过。验收 SQL 现在分别核对兑换码表的直接授权和应用实际使用账号的有效权限。本次修正仅更新验收规则，继续使用已应用的 0027。 [首次发布记录](https://github.com/kyriswu/huahuo-server/actions/runs/48484981198)
