# 文件解析服务

## 业务入口

App 上传原件到 OSS 后提交 Resource ID。首页由资产创建或原件替换接口登记文件，聊天由 Agent 的附件准备和消息提交入口登记文件。两者使用同一账号、Resource ID 和对象版本的 `file_documents` 记录及 `file-document.parse` 任务。支持 PDF、DOCX、XLSX、PPTX、TXT、MD、CSV、HTML 和 HTM。

解析结果发布到 Manticore 分片表，PostgreSQL 保存摘要、章节范围、版本及任务引用。完整正文和关键词读取方式见[共享文件解析](manticore-file-assets.md)。旧独立 URL 导入、独立文本导入以及旧聊天单文件提交模式均已退役。聊天文档使用 Agent 附件入口。

## 处理节点与任务

Admin 的「运行配置 → 处理节点」管理 Docling 节点、地址和可用容量。「文档解析」保留真实业务任务日志。解析试用面板及临时试用 API 已退役。

Worker 对轻量文本和符合条件的 PDF 执行本地解析，其他文档提交给已配置的异步节点。每次节点分配记录实际提交身份、原件身份和节点参数。请求正文和回执经内部认证回调保存，短暂节点不可用、Worker 重启及远端提交结果不明确时沿用现有任务状态和回调恢复机制。

文件正文先写入 Manticore，再在 PostgreSQL 发布可读取的文件元数据。成功后的文件资产与待回答的聊天任务通过共享文件任务的完成事务继续执行。Scheduler 修复丢失的任务投递，回调重复时依照原持久身份核验。任务取消及原件引用变化由现有任务与资源生命周期处理。

## 验证

`pnpm test:integration --ci-group=workflows` 启动隔离 PostgreSQL、Redis 和 Manticore，验证文件导入、同源复用、回调、等待恢复、取消以及关键词、全文、范围读取。真实 Docling 或 OSS 验收使用已授权的测试资源。历史独立导入协议与验收见[原文档提取验收](../acceptance/document-extraction.md)。
