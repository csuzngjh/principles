---
"@principles/core": patch
"create-principles-disciple": patch
---

统一治理工作台（SPEC M5）：七个工作台页面跨工作区读取（合并列表 + 每库面板 + 逐库寻址写入）、逐库渐进式落定；修复聚合读取的单源锁忙失效（ERR-243：Console 全部只读打开带上 250 ms busy 上限，core 的 runtime state handle 透传 `busyTimeoutMs`）；无 Ledger 的工作区在合并读取中被命名为 `ledger_missing` 而非代答空列表；三处写入路径加双击重入护栏。
