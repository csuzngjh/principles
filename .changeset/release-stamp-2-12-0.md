---
"create-principles-disciple": patch
---

为产品版本 2.12.0 重铸安装器 payload 身份戳：main 自 2.11.0 后交付 executable RuleCode 链退役（RulePolicy V2 成为唯一准入）、RulePolicy 生成/晋升/预算多处修复与首个 Console live promotion、forward-observation 真实授权机制（PRI-1343：workspace/host 绑定、时限、可撤回的 bounded pilot 授权，synthetic 与 real 严格隔离）、OpenClaw Code Mode 受治理写入分类修复。Owner 2026-12-12 决策按 minor 发布 2.12.0。兼容下限声明为 2.11.0：本次发布未引入 schema DDL 变化，state.db baseline 004 与 trajectory schema v4 保持不变，2.11.0 工作区数据保持可读；2.11.0 是唯一在用的线上安装版本。新的 installer patch cohort 让签名频道能以 productVersion=2.12.0 发布新的不可变 release 身份。
