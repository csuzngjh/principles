---
"create-principles-disciple": patch
---

为产品版本 2.11.0 重铸安装器 payload 身份戳：main 自 2.10.0 后交付 RulePolicy 自我改进链（refinement / challenger / communicate）、恢复控制面 shell 语法修复，以及控制台 declaration credibility 与 fact requests 等 Owner 可见能力。Owner 2026-12-09 决策按 minor 发布 2.11.0。兼容下限继续声明为 2.9.0：对 2.9.0 bump 提交 adca25d9c 至本 cohort 的生产 schema diff 取证显示，state.db 仅有附加式对象/列（含 fact_requests）与索引/触发器，trajectory schema 无差异，未引入新的破坏性 DDL；缺少新增 baseline 对象的 schema-004 工作区仍按设计 fail closed，Owner 需在更新后显式运行 `pd runtime init --confirm --rebuild-preserve-data --workspace <dir>` 归档重建并导入兼容行。新的 installer patch cohort 让签名频道能以 productVersion=2.11.0 发布新的不可变 release 身份。
