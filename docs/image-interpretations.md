# 单图解读基础服务

业务模块用已有的 `StorageService` 初始化一次，之后直接调用 TypeScript 方法。`scope` 沿用业务当前用户和会话。

```ts
import { createImageInterpretations } from '../image-interpretations/service.js';

const images = createImageInterpretations(storageService);
const { text } = await images.interpret(scope, resourceId, signal);
```

`interpret` 返回 `{ resourceId, text }`，`signal` 可选。一次解读一个 `resourceId`，多张图由调用方并发。支持 JPEG、PNG、WebP、GIF，最大 20 MiB。已认领的 Resource 和当前用户已完成、未过期的临时上传均可解读，权限由现有存储服务校验。

每张原图或每个切片经 huahuo-agent 调用一次模型，结果由业务决定如何保存。调用方重试会再次执行模型。

图片笔记的 Worker 按任务所属账号读取已认领的永久资源。原会话失效后可继续，账号停用、跨账号读取和读取临时上传回执均被拒绝。每条笔记支持 1 到 9 张图，原图和切片共用每条笔记最多 3 个并发模型请求。处理结果按原图顺序写入正文。直接上传的图片笔记到此完成，不自动生成纲要。链接导入仍按原有逻辑生成纲要。[图片笔记行为](content-assets.md)

超级管理员在「AI 模板配置 → 图片解读」修改并点击「保存提示词」，最长 10,000 字符。保存后新的业务调用读取更新后的配置。已有运行配置快照的请求沿用其快照。

Server 先校验图片归属并签发可从公网访问的 OSS HTTPS 链接，再使用 `HUAHUO_AGENT_BASE_URL` 私网地址调用 Agent 的 `POST /internal/v1/image-interpretations`。

Agent 使用 `deepseek/deepseek-flash`，将完整签名链接作为 `image_url.url` 发给 DeepSeek。DeepSeek 直接读取图片。[DeepSeek 视觉文档](https://api-docs.deepseek.com/guides/vision/)

调用失败时抛出错误，由调用业务决定如何处理。模型调用最多等待 90 秒。

## 图片入口的长图处理

仅图片笔记的后台任务使用此流程。Worker 校验归属后通过 OSS `image/info` 读取宽高，沿用原对象版本。宽高均不超过 8192 像素时使用原图。超限轴按目标长度 4200 像素均分，相邻切片重叠至少 256 像素，首尾对齐原图。双轴超限时逐行从左到右处理。单边超过 30000 像素或总像素超过 2.5 亿时拒绝解读，仍受 [OSS 图片处理限制](https://www.alibabacloud.com/help/en/oss/user-guide/overview-17)和原有文件大小限制约束。

使用 [OSS 原生裁剪](https://www.alibabacloud.com/help/en/oss/user-guide/custom-crop)生成私有对象的限时签名 URL，切片输出为质量 95 的 JPEG，不缩放。仅在请求切片时由 OSS 生成，原图和轮播保持不变。切片不落盘，不新增 Resource。单片解读沿用后台提示词，长度允许时附加位置和输出要求。按阅读顺序拼接，去除接缝处完全相同的重叠文本。不同措辞、不同 Markdown 格式的描述可能重复。任何一片失败都不写回部分结果，写回前仍校验原文版本和图片归属。

## 验收记录

2026-12-28 核对 App `535fcb2` 的 `CDPhotoAssetImport`，上传后仍以图片 Markdown 创建一条资产。未修改客户端、公开契约、数据库或部署配置。

- 单元测试 81 项，覆盖切片范围、网格顺序、签名和异常处理。隔离 PostgreSQL、Redis 集成测试 18 项，使用 OSS 和 Agent 替身，覆盖多图并发、乱序返回、单片失败、尺寸读取失败和编辑保护。
- 另用 1080 × 12064 的 PNG 实测。原图直接提交 DeepSeek 返回 400，明确提示单边上限 8192。测试桶返回的三张 1080 × 4200 的 PNG 切片本地均可读，但 DeepSeek 报过 URL 下载失败。改用相同坐标和分辨率的 JPEG 切片，两轮各三次请求均为 200。下载失败的具体网络原因未确定。
- 两轮均使用隔离数据库、真实 Redis 队列、测试 OSS 和 DeepSeek Flash。通过 Fastify 注入请求获取上传凭据、直传原图、完成上传并创建资产，由 Scheduler 投递给 Worker。独立 Agent 进程未配置，使用本地 HTTP 转发器按内部协议将签名 URL 和提示词传给 DeepSeek。两轮从投递到任务成功分别约 6.06 秒、5.44 秒。详情均为 `ocrStatus=succeeded`，只有一张原图，五个方案按序出现。存在小字误读和局部描述重复。已清理本次测试对象，未部署到共享环境。

### 既有验证

隔离 PostgreSQL/Redis 集成测试直接调用库，使用本地 Agent 替身和 OSS 签名。Server HTTP 测试验证不存在图片解读路由或 OpenAPI 条目。Agent 测试拦截发给 DeepSeek 的请求，验证完整签名链接原样传递，且没有其他出站请求。

2026-12-08 本机联调用真实 Server 库、Agent 路由和 DeepSeek，存储签名替换为官方公开样图链接。`deepseek-flash` 返回 HTTP 200，从调用库到收到结果约 3.1 秒，识别出草地上的小狗和小鸭。数据库为隔离 PostgreSQL，提示词从运行配置读取。样图来自[阿里云 OSS 文档](https://www.alibabacloud.com/blog/598746)。

私有测试桶的上传请求返回 `InvalidAccessKeyId`，真实上传和签名链接读取待使用有效测试凭据验证。隔离容器已清理。

四个 Server 角色都有运行配置读取路径。等 test 滚动更新完成后再保存自定义提示词。若需回退到不认识此配置键的旧版本，先用当前 Admin 将提示词恢复为默认值，保存时会移除该键。
