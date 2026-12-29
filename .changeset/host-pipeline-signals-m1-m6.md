---
'@principles/host-runtime': patch
'@principles/pd-cli': patch
'@principles/workbuddy-adapter': patch
'create-principles-disciple': patch
---

SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE PR C (M1/M2/M3/M6 + §8/§9.1 negatives):

- WorkBuddy 实时纠正识别实际开关一致性：`isWorkbuddyLiveKeywordPainActive`（host-runtime）成为 hook 预检与准入闸门的唯一判定（原先两种极性并存）；安装器升级不再覆盖 Owner 的显式 `enabled: true`；采集健康区分对话记录与独立实时识别的真实状态；卡片提供「开启实时识别」单一入口（复用既有注册旗标 PATCH，宿主集成关闭时 409 拒绝并给出 nextAction）。
- Codex 卸载清理覆盖插件注册的每一个事件：`CODEX_EVENTS` 补上 `Stop`（修复卸载残留——PD 拥有的 Stop 组在卸载后仍每回合执行），并由「从真实插件清单生成夹具」的契约测试钉住。
- §9.1 负例自动化：缺助手轮次（Stop 已到、助手轮未达——只存用户轮，绝不从 last_assistant_message 伪造；Stage-2 上下文以 0 为已证无前序助手轮）、停用中在途任务（禁用不被在途任务阻塞；迟到完成不复活；重复禁用收敛 409）。
- M6 双宿主 TestDouble 全链：拒学（高置信 NONE 判定→resolved_none、零 Pain、不投毒后续纠正）与失败恢复（分类器失败→带尝试次数挂起→下一周期恰一次准入），两宿主各自经真实 hook+摄取+准入状态机验证。
