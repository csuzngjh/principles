---
title: PD 使用入口
description: 通过 OpenClaw 技能、CLI 和 Console 使用 PD。
---

# PD 使用入口

PD 插件不再注册 OpenClaw 聊天斜杠命令。

| 任务 | 入口 |
| --- | --- |
| 在对话中登记有锚点的纠正 | 经 Owner 明确授权后，请 Agent 使用 `pd-pain-signal` 技能和会话绑定的 MCP 工具 `pd_submit_pain`。 |
| 检查健康状况和配置 | 在工作区终端运行 `pd health --json` 或 `pd config doctor`。 |
| 审查证据和管理原则 | 在工作区终端运行 `pd console open`。 |
| 查询终端命令 | 运行 `pd --help`。 |
| 维护长期决策背景 | 参照 [Principle Context 指南](./principle-context.md)，由 Owner 决定确认后的内容。 |

更多操作流程见[用户指南](./user-guide)。
