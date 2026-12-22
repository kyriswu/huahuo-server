# 独立内容导入退役

`/api/v1/text-ingestions` 与 `/api/v1/rag/ingestions` 已退役。文档统一由[共享文件解析](manticore-file-assets.md)处理，普通文本可通过资产创建接口保存并参与混合检索。历史导入记录及已执行的 SQL 迁移保留，现有运行代码不再读取或写入旧导入索引。
