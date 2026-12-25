# 独立内容导入退役

`/api/v1/text-ingestions` 与 `/api/v1/rag/ingestions` 已退役。文档统一由[共享文件解析](manticore-file-assets.md)处理，普通文本可通过资产创建接口保存并参与混合检索。历史导入记录及已执行的 SQL 迁移保留，现有运行代码不再读取或写入旧导入索引。

## 测试集合退役

完成本期发布、确认旧任务已结束且旧 API 返回 404 后，从当前测试 Worker 执行 `node scripts/release/changes/20261222-retire-independent-imports/retire-test-document-keywords.mjs` 做只读盘点。盘点会验证测试环境、当前 Milvus 连接、集合 ID、保留集合身份和 Manticore 图谱读回。

对照已授权的旧集合 ID 后，使用同一脚本的 `--apply --expected-id <盘点确认的集合ID> --connection-id <盘点确认的连接标识>` 完成退役。脚本再次检查身份、别名、任务和资产引用，取消旧派生构建的发布，删除旧集合，验证保留集合及旧构建的清理状态。当前测试目标之外的历史记录保留。此脚本限定测试环境。
