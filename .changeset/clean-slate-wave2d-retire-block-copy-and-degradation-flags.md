---
"@principles/core": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Clean-Slate Wave 2D: retire the graduated `principle_receipt_block_copy` and `diagnostician_llm_degradation` feature flags (graduated default-on since PRI-571 / 2026-08-24). OpenClaw RuleHost gate blocks now unconditionally render enriched principle-attribution receipt copy (falling back to generic copy with an rc-9 warning only when metadata is unresolved), and `BasePeerRunner` unconditionally applies ADR-0019 rate-limit graceful degradation when `effectiveConfig` is provided.
