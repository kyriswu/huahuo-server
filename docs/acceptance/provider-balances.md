# 供应商低余额告警

维护 Worker 在现有 `maintenance:links.health` 任务中检查账户余额。每个已配置的供应商各自判断，余额折合人民币**严格低于 5 元**时提醒一次。恰好 5 元不报警。首次检查已低于阈值也会提醒。多家同轮触发时合并为一张橙色卡片。

## 读取与计价

[账户查询](../../src/integrations/data-providers/balances.ts)只使用现有 Worker 凭据和固定供应商域名。美元按采集账本的预算汇率 1 美元折 7 元，按未舍入的金额判断。消息同时显示美元原值和人民币估算。汇率不随市场自动调整。

| 供应商 | 余额来源 | 口径 |
| --- | --- | --- |
| JustOneAPI | [官方 MCP](https://justoneapi.com/zh/mcp) 的 `get_account_balance` | 使用 `balance` 和 `currency`，不把冻结前的账面金额当作可用余额。官方标明余额查询免费 |
| TikHub | [GET /api/v1/tikhub/user/get_user_info](https://docs.tikhub.io/186826050e0) | 读取 `user_data.balance` 美元付费余额。部分接口不接受[免费额度](https://tikhub.io/pricing)，不计入 `free_credit`。账户查询文档未明确单价，未实测扣费 |
| DataXAPI | [GET /v1/account](https://dataxapi.com/zh/docs/authentication/) | 读取 [账户响应](https://dataxapi.com/openapi.json) 的 `data.balance` 美元余额，排除单个 Key 的预算上限。官方标明查询免费 |

## 发送规则

- [通知逻辑](../../src/integrations/data-providers/notifications.ts)复用 `HUAHUO_MESSAGE_URL` 对应的 elon 渠道。没有发送地址或供应商凭据时不发起相应的余额查询。技术健康检查按原周期执行。
- 共用队列前缀和环境的 Worker 在 Redis 中原子领取检查任务。正常情况下每 15 分钟检查一轮。余额未知、币种不支持、超时和响应错误只记固定警告码，不产生告警或清除已发生的低余额状态。余额数据不改变技术健康状态、采集计费或供应商选择。
- 低余额持续期间不重复发送。确认余额回到 5 元或以上时解除记录，不额外通知。下次跌破阈值可再次发送。更换供应商凭据后按新凭据重新判断。Redis 只记录检查限时标志和已提醒凭据的摘要。缓存清空后仍然低余额可能再次提醒。
- Auth 明确拒绝的通知留待下一轮重查。超时、冲突、缺少有效回执等结果不明确的情况不自动重发。告警不包含供应商账户名、邮箱、密钥或原始响应。

## 指定群成员

在维护 Worker 配置 `PROVIDER_BALANCE_MENTION_USER_IDS`，使用英文逗号分隔飞书 Open ID 或 User ID，重复 ID 自动合并，最多 20 人。Compose 从环境文件读取，Kubernetes 使用已有 `huahuo-worker-env`。留空照常发群消息，禁止填入 `all`。余额不足和接口异常两类橙色卡片共用该名单。接口恢复卡片为绿色，不提及成员。

从[飞书 API 调试台](https://open.feishu.cn/api-explorer)按[获取 User ID 的说明](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-user-id)选择目标成员并复制成员 ID，不需要实际发送消息。收件人须在机器人所在群中。若使用 Open ID，需确认它适用于发送方应用。[飞书自定义机器人说明](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot?lang=zh-CN)

卡片通过 Auth 的 `{card}` 请求体发送，使用[飞书卡片的提及语法](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/rich-text)，例如 `<at id=ou_example></at>`。短信验证码仍使用 `{text}`。请勿将个人 ID 或发送地址提交到仓库。

## 验证范围

- [余额单元测试](../../tests/unit/provider-balances.test.ts)覆盖金额和币种、边界、不同协议、失败隔离、两人提及、去重、投递不确定及角色配置。已用模拟值解析本地与云端 Compose、核对 Kubernetes Worker 对配置的引用。
- [Redis 并发测试](../../tests/integration/provider-balances.test.ts)使用 8 个 Worker 实例模拟同轮执行，验证查询限频、低余额去重、未知状态、充值后再次告警。供应商及 Auth 响应使用替身，不读取真实账户余额，不发送真实飞书消息。
- 2026-12-31 通过 elon 各发送一张标明测试的接口异常、余额不足和接口恢复卡片。飞书群内确认两张橙色告警均显示两位负责人的提及，绿色恢复卡片无提及。测试数据为模拟值，未核实收件人设备弹窗或供应商实际扣费。
