---
'create-principles-disciple': patch
'@principles/core': patch
'@principles/host-runtime': patch
'@principles/pd-cli': patch
---

SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 PR D（§7.1 / §10 / M7 离线 / M8 回归钉住）：

- 采集健康每宿主 16 环节可展开「管道链路」：每环节带 SPEC 五元组（最后成功时间/证据引用/当前原因/恢复动作/未验证提示），默认突出第一处断点；not_found 与 Owner 待决不算故障（§5.4）；工作区级事实显式标注 scope。`@principles/core` 的变更为 test-only（M7 离线三验），patch 声明仅用于通过发布意图守卫的显式声明。
- §10 数据集交接只读映射：每条正式 Pain 一行，按原生 ID 定位宿主/版本/轨迹顺序/任务尝试/候选/批准/LEDGER 原则/激活版本/投递/后续机会/缺口/演练标记；五项消费者不变量（ID 冲突/时间错位/缺项/同源重复/测试污染）由构建器自检强制。
- service-host 状态路由遵守 §7 单源预算（30s 串行等待 → 3s 有界，迟到值丢弃）。
- M8 四回归中三项（缺序/开关实际关闭/分类积压）经链路环节钉住，版本不支持由 codex 版本分类器既有测试覆盖。

- 修正宿主链路统计归属、待证与成功时间口径、OpenClaw 原生观测、WorkBuddy 实际识别开关及只读健康收集；真实路由和页面回归覆盖。
