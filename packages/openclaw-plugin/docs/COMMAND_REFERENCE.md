# Principles Disciple Command Reference

> 当前版本重点：EP (Evolution Points) 系统已接替 trust score 成为唯一门控机制。  

---

## 现行入口

OpenClaw 插件不再注册聊天斜杠命令。请参阅[现行入口](../../website/zh/docs/slash-commands.md)，使用 Skills、CLI 或 PD Console。

## EP 等级说明

| 等级 | EP 要求 | 权限 |
|---|---|---|
| Seed | 0 | 只读 + 基础文档 |
| Sprout | 50 | 单文件编辑 |
| Sapling | 200 | 多文件 + 测试 + 子智能体 |
| Tree | 500 | 重构 + 风险路径 |
| Forest | 1000 | 无限制 |

---

## 观察窗口建议

在进入 `Phase 3 capability shadow` 之前，优先每天检查：

1. `user_empathy` / `system_infer` 是否稳定进入 `events.jsonl`
3. summary 是否仍然需要 `partial` 警告才能解释当前状态
4. EP 积累是否正常驱动等级提升
