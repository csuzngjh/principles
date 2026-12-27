---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/pd-cli": minor
"create-principles-disciple": patch
---

Upgrade mode declarations to Clean-Slate `ModeDeclarationV2` with embedded `decisionBasis`, add deterministic on-demand `evaluateDecisionConsistency`, wire read-only diagnosis evidence hints, and render 3-step causal summaries in `pd-console` (`SPEC-PD-RULE-POLICY-DECISION-CHAIN-001` v0.4). Removes `ModeDeclarationV1` and `validateModeDeclarationV1` from `@principles/core/runtime/internalization/rule-policy-modes`.
