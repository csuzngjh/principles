---
"@principles/core": patch
"create-principles-disciple": patch
---

Clean-Slate Wave 2B: retire post-cutover `diagnostician_split_pipeline` and `story_a_approval_completion` feature flags:

- Remove `diagnostician_split_pipeline` and `story_a_approval_completion` from `DEFAULT_FEATURE_FLAGS` and `QUIET_FLAG_LIFECYCLE`, and sync stale default-off evidence descriptions for `automatic_pain_submission`, `codex_conversation_ingestion`, `workbuddy_conversation_ingestion`, and `workbuddy_live_keyword_pain`.
- Remove the PRI-638 `diagnostician_split_pipeline=false` cutover shim from `pd-config-effective.ts` and `pd-config-store.ts` (`internalAgents.agents.diagnostician.enabled` is the sole authority).
- Remove the `story_a_approval_completion` flag gate from `ApprovalsConsoleModel.dispatchActivationAfterApproval` (approval completion dispatches activation unconditionally).
