---
'create-principles-disciple': patch
'@principles/core': patch
'@principles/host-runtime': patch
'@principles/codex-adapter': patch
---

改善宿主管道健康重试与状态诊断：读取失败后可再次展开重试，成功仍按需读取；区分状态库缺失、不可读和缺表，不再把已有数据库误报为未初始化。补同一原则停用后批准新版本的 SQLite 投递回归验证；修正 Codex 原生时间证据归属，避免旧观测误留在后续时间窗口。
