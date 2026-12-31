---
'create-principles-disciple': patch
'@principles/core': patch
'@principles/pd-cli': patch
---

修复诊断父任务恢复后已耗尽额度的失败子环节仍无法运行的问题；控制台与 CLI 原子恢复失败环节，保留已成功环节及产物。
