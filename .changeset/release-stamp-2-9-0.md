---
"create-principles-disciple": patch
---

为产品版本 2.9.0 重铸安装器 payload 身份戳：Owner 2026-12-04 决策将 pain-detection R1–R5 及当前 main 的 Clean-Slate 状态作为明确的 breaking release 发布，不提供向下兼容或产品化迁移。新的 installer patch cohort 让签名频道能以 productVersion=2.9.0 与 dataSchemaForwardReadableFrom=2.9.0 发布新的不可变 release 身份，旧版安装会被普通更新守卫明确拒绝，而不是在 schema 不兼容后被静默降级。
