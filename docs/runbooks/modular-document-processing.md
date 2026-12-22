# 模块化文档处理

索引能力使用通用的 `keyword` 和 `hybrid`。`snapshotForSource` 按业务来源选择索引能力与存储目标，`tablesForSource` 选择对应构建表和分块表。 [知识库手册](milvus.md)

- 文件资产和聊天附件复用共享解析任务，解析正文分片进入 Manticore。独立文件和文本导入走 Milvus 关键词索引。接线与失败恢复见[文档提取手册](document-extraction.md)。
- `analyzeDocumentStructure` 独立产生 H1–H6 TOC 和临时章节范围，不访问数据库或向量库。
- `splitSourceSpans` 统一使用 LangChain.js `RecursiveCharacterTextSplitter`，按 Unicode 码点限制长度，回填原文中被库修剪的空白并计算核心范围。Milvus 混合索引上限 800 码点、最多重叠 50，独立导入关键词索引上限 2000 码点、无重叠，Manticore 文件上限 2000 码点、最多重叠 50。
- 混合索引通过 `splitKnowledgeContent` 保留原文身份，依据 Markdown 章节、表格和图片笔记的结构组织范围，分别生成稠密输入和稀疏输入，并记录实际输入哈希。Qwen 输入预算以 UTF-8 字节保守估算。
- `indexKeywordChunks` 通过 `KeywordIndex` 写文本。`indexChunks` 把准备好的分块向量化并写入指定目标。两者由入库服务调用。
- `KnowledgeIndexJobs` 组合这些能力，负责固定配置与路由、事务中的授权/修订/租约、元数据持久化、发布和清理。

临时章节的查询响应 `parentId` 指向整篇资产或资料记录。切片配置身份为 `langchain-recursive-1.0.2-v1`，构建与修复使用同一实现。测试切换通过 [维护命令](rag-langchain-cutover.md) 清理过期的 Milvus 派生索引，原文和文件引用独立保留。
