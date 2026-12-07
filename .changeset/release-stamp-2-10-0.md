---
"create-principles-disciple": patch
---

为产品版本 2.10.0 重铸安装器 payload 身份戳：main 自 2.9.0 后交付 RulePolicyV2 / mode surface 与 Clean-Slate 清理。Owner 2026-12-07 决策通过控制台普通更新发布本版，并将 dataSchemaForwardReadableFrom 声明为 2.9.0；已初始化的 schema-004 工作区若缺少 mode_declarations / policy tables，运行时仍按设计 fail closed，Owner 需在更新后显式运行 `pd runtime init --confirm --rebuild-preserve-data --workspace <dir>` 归档重建并导入兼容行。新的 installer patch cohort 让签名频道能以 productVersion=2.10.0 发布新的不可变 release 身份。
