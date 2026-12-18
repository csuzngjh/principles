---
"create-principles-disciple": patch
---

为产品版本 2.14.0 重铸安装器 payload 身份戳：main 自 2.13.1（79348b7f4）后交付会话级异步分层提示词选择（Phase 1–3，PR #3106/#3107/#3108）、Owner 审批简报与审批阅读体验修复（PRI-1355，PR #3116）、无常规手动配对的规则来源自动恢复（PRI-1352，PR #3119）、增强版 R5 空闲轮次审计（头尾证据保留、确定性客观验证事实与 7 天有效性记分卡，PR #3123/#3126/#3127）、PD Companion 本地反馈草稿（PR #3128）以及预算佐证修复（PR #3105）。Owner 2026-12-18 决策按 minor 发布 2.14.0。兼容下限声明为 2.12.0：对 2.13.1（79348b7f4）至当前 main 的 schema 核验确认 sqlite-connection.ts 与 trajectory-schema.ts 无破坏性 DDL 变更，历史工作区数据保持前向可读。新的 installer patch cohort 让签名更新频道能以 productVersion=2.14.0 发布新的不可变 release 身份。
