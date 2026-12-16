---
"create-principles-disciple": patch
---

为产品版本 2.13.1 重铸安装器 payload 身份戳：main 自 2.13.0 后交付 internalization 任务状态机在写边界的状态迁移 enforcement（SPEC-002 PR B）、formal-verification M3 stateful stress harness 与 I1/I6-I9 不变量负控制（测试设施），以及 RulePolicy evaluator prompt 对 rulePolicy/generationReport 的去重压缩，修复真实 artifact 因重复携带而超过 evaluator 50,000 字符输入上限、无法进入评审的问题。Owner 2026-12-16 决策按 patch 发布 2.13.1。兼容下限声明为 2.13.0：本次发布未引入生产 schema DDL 变化；对 2.13.0 产品版本提交 fedb1ee23 到当前 main 的 diff 检查显示，state.db 权威 schema 文件 packages/principles-core/src/runtime/store/sqlite-connection.ts、trajectory schema 文件 packages/principles-core/src/runtime/trajectory-schema.ts 与 v3 baseline 文件均无变化，production source 新增 CREATE/ALTER/DROP TABLE、CREATE INDEX 或 schemaVersion/schema.version 变更计数为 0；当前源码仍声明 STATE_DB_SCHEMA_VERSION=004 与 TRAJECTORY_SCHEMA_VERSION=4，因此 2.13.0 工作区数据保持可读。新的 installer patch cohort 让签名频道能以 productVersion=2.13.1 发布新的不可变 release 身份。
