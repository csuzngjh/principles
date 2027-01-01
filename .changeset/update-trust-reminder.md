---
'@principles/pd-console': patch
'create-principles-disciple': patch
---

PRI-1376: 更新完成后按宿主提示手动步骤，并在 Codex 钩子失信时给出持久断点。

安装器把每次安装产生的 per-host 更新后指引（postInstall）记入事务日志的 confirmed 转移；ReleaseManager 的 applied 结果与控制台事务读取路径透传同一指引。全量更新完成后，控制台更新页显示「接下来你要做什么」面板：Codex → 打开 Codex Desktop → Settings → Hooks → Principles Disciple，把 5 个开关全部打开（信任）；WorkBuddy → 新开会话或输入 /reload-plugins；OpenClaw → 无需操作。旧日志没有该字段时不渲染面板。

原则使用读模型新增两个 Codex 数据采集断点（信任判定只来自 `pd health --host codex` 这一个 CLI 权威，控制台不自行重推）：`hooks_not_trusted`（钩子内容已变更/未受信任）与 `hooks_not_arriving`（已受信任但窗口内没有任何 Codex 观测数据），i18n 文案直接给出 Codex 桌面的确切点击路径。
