# 单图解读基础服务

业务模块用已有的 `StorageService` 初始化一次，之后直接调用 TypeScript 方法。`scope` 沿用业务当前用户和会话。

```ts
import { createImageInterpretations } from '../image-interpretations/service.js';

const images = createImageInterpretations(storageService);
const { text } = await images.interpret(scope, resourceId, signal);
```

`interpret` 返回 `{ resourceId, text }`，`signal` 可选。一次解读一个 `resourceId`，多张图由调用方并发。支持 JPEG、PNG、WebP、GIF，最大 20 MiB。已认领的 Resource 和当前用户已完成、未过期的临时上传均可解读，权限由现有存储服务校验。

库经 huahuo-agent 调用一次模型，结果由业务决定如何保存。调用方重试会再次执行模型。

图片笔记的 Worker 按任务所属账号读取已认领的永久资源。原会话失效后可继续，账号停用、跨账号读取和读取临时上传回执均被拒绝。每条笔记支持 1 到 9 张图，最多同时处理 3 张。处理结果按原图顺序写入正文。直接上传的图片笔记到此完成，不自动生成纲要。链接导入仍按原有逻辑生成纲要。[图片笔记行为](content-assets.md)

超级管理员在「AI 模板配置 → 图片解读」修改并点击「保存提示词」，最长 10,000 字符。保存后新的业务调用读取更新后的配置。已有运行配置快照的请求沿用其快照。

Server 先校验图片归属并签发可从公网访问的 OSS HTTPS 链接，再使用 `HUAHUO_AGENT_BASE_URL` 私网地址调用 Agent 的 `POST /internal/v1/image-interpretations`。

Agent 使用 `deepseek/deepseek-flash`，将完整签名链接作为 `image_url.url` 发给 DeepSeek。DeepSeek 直接读取图片。[DeepSeek 视觉文档](https://api-docs.deepseek.com/guides/vision/)

调用失败时抛出错误，由调用业务决定如何处理。模型调用最多等待 90 秒。

隔离 PostgreSQL/Redis 集成测试直接调用库，使用本地 Agent 替身和 OSS 签名。Server HTTP 测试验证不存在图片解读路由或 OpenAPI 条目。Agent 测试拦截发给 DeepSeek 的请求，验证完整签名链接原样传递，且没有其他出站请求。

2026-12-08 本机联调用真实 Server 库、Agent 路由和 DeepSeek，存储签名替换为官方公开样图链接。`deepseek-flash` 返回 HTTP 200，从调用库到收到结果约 3.1 秒，识别出草地上的小狗和小鸭。数据库为隔离 PostgreSQL，提示词从运行配置读取。样图来自[阿里云 OSS 文档](https://www.alibabacloud.com/blog/598746)。

私有测试桶的上传请求返回 `InvalidAccessKeyId`，真实上传和签名链接读取待使用有效测试凭据验证。隔离容器已清理。

四个 Server 角色都有运行配置读取路径。等 test 滚动更新完成后再保存自定义提示词。若需回退到不认识此配置键的旧版本，先用当前 Admin 将提示词恢复为默认值，保存时会移除该键。
