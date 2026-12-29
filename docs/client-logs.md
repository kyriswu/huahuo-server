# 用户手动上传日志

客服收到问题反馈后，请用户在 App 选择本机的问题发生日期并确认上传。客服在管理后台「用量与日志 → 用户日志」输入用户 ID 和日期范围，下载对应 ZIP 交给排查人员。原包保存在私有 OSS，PostgreSQL 按包记录用户、设备日期、上传完成时间、文件大小、对象版本及保留期限。服务端只读取文件头校验 ZIP 标识，不展开文件、不索引日志正文。是否交给 AI 分析由下载后的排查人员决定。

## App 接入

1. 只打包当前登录账号被选日期的 UTF-8 JSONL，按日生成一个 ZIP。打包时排除旧版含 `result: success` 的日志行。用户确认后才发起请求。
2. 向 `POST /api/v1/media/upload-token` 传 `fileName`（以 .zip 结尾）、`mimeType: application/zip` 和 `sizeBytes`，省略 `sourceKind`。单包默认上限 **104,857,600 字节（100 MiB）**，实际生效值是后台 `storage.maxUploadBytes` 与部署 `HTTP_UPLOAD_HARD_MAX_BYTES` 的较小值。
3. 沿用签名返回的 PUT 地址和请求头直传 OSS，并调用现有上传确认接口。进度查询及取消沿用原流程。每个确认成功的包单独登记。
4. 携带 App 登录凭据和一个新的 `X-Idempotency-Key` 调用 `POST /api/v1/client-logs`。超时后用同一键和相同请求体重试。示例请求体与成功响应如下。

```json
{"resourceId":"d22c87c3-352c-45c7-ae7b-77ae335b81f5","logDate":"2026-12-20"}
```

```json
{"success":true,"data":{"logId":"58279299-d475-4cff-9485-a938e2c320da"},"traceId":"example-trace"}
```

同一资源重复登记同一日期返回原编号；另一份资源即使日期相同也独立保留。重用同一键修改请求返回 409 `IDEMPOTENCY_CONFLICT`。用新键给已登记资源改日期返回 409 `CLIENT_LOG_DATE_CONFLICT`。资源归属不符或尚未上传完成返回 404 `RESOURCE_NOT_FOUND`；其他业务已认领的资源返回 409 `UPLOAD_ALREADY_CLAIMED`；文件名、MIME 或文件头不符合日志 ZIP 要求返回 400 `CLIENT_LOG_ZIP_REQUIRED`。日志包不走通用素材播放接口。

App 参照版本为 huahuo-ai 的 `4a3767d8`。这个版本的本地日志按账号隔离，已有按日期勾选的页面。仍需在 App 接入确认、旧行过滤、打包、直传及登记。

## 客服权限和保留期

超级管理员可直接使用。普通运营账号默认无权读取，部署维护人员可用参数化 SQL 为指定的现有后台账号授权或撤销。第二个参数取布尔值，权限在下一次查询或下载时生效，无需将客服提升为超级管理员。

```sql
UPDATE public.admin_users SET can_read_client_logs = $2::boolean
 WHERE id = $1::uuid AND NOT disabled RETURNING id, can_read_client_logs;
```

列表入口是 `GET /admin/api/v1/client-logs`。可传 `userId`、含首尾日期的 `from`、`to`，按上传时间和日志编号倒序，每页 30 个包。若 `data.hasMore` 为真，下一页传上一页最后一条的 `uploadedAt`、`logId` 作为 `before`、`beforeId`。日期列保留设备当地日期，上传时间列按北京时间展示。旧版临时回执缺少完成时刻时采用登记时刻。

用户 ID 右侧的「手机号」列沿用用户列表的规则。查询时读取账号当前已验证的脱敏手机号（`phoneMasked`，例如 `138****1234`）。没有已验证号码时返回 `null`，页面显示「未绑定」。历史日志同样适用，无需重新上传。

`GET /admin/api/v1/client-logs/{logId}/download` 在每次请求时核对后台会话和授权，按已登记的 OSS 对象版本流式下载。未登录返回 401，缺少权限返回 403。分享后台链接仍需通过相同检查。

日志不占用户素材额度。自登记起保留 30 天，到期即从列表和下载接口隐藏，维护 Worker 随后分批删除 OSS 原包和登记记录。删除失败保留记录并重试。
